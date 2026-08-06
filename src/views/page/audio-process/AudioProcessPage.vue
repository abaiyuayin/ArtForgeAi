<script setup lang="ts">
// AudioProcessPage：音频处理页面
// 核心功能：
//   1. 多音频文件上传（支持 MP3/WAV/OGG/M4A 等浏览器可解码格式）
//   2. 音频裁剪（在波形图上拖动两端手柄选择保留区间）
//   3. 去杂音（高通+低通滤波 + 平滑噪声门限，可调强度）
//   4. 多音频音量统一（峰值统一到目标电平）
//   5. 批量导出（WAV/MP3，支持 ZIP 打包下载）
import { ref, computed, inject, onMounted, onActivated, onUnmounted, nextTick } from 'vue'
import { saveAs } from 'file-saver'
import UploadZone from '../../components/UploadZone.vue'
import HelpBtn from '../../components/HelpBtn.vue'
import { consumePendingAudios } from '../../../stores/audioBridge'

// 翻译函数：从父组件注入，无则返回 key 本身
const t = inject<(key: string) => string>('t', (key) => key)
// 事件：状态栏消息、toast 提示、loading 遮罩
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
}>()

function setStatus(msg: string) { emit('status', msg) }
function toast(text: string, type: 'info' | 'success' | 'warning' | 'error' = 'info') { emit('toast', text, type) }
function loading(open: boolean, text?: string) { emit('loading', open, text) }

// ============ 类型定义 ============
// 单个音频项的数据结构，承载文件、解码结果、裁剪/处理参数与处理产物
interface AudioItem {
  id: string                          // 唯一标识，用于 v-for key 与 DOM 查找
  file: File                          // 原始文件
  name: string                        // 文件名（不含扩展名），用于显示和导出命名
  format: string                      // 文件格式（扩展名小写）
  audioBuffer: AudioBuffer | null     // 解码后的音频缓冲（原始数据，处理时基于此派生）
  duration: number                    // 时长（秒）
  size: number                        // 文件大小（字节）
  sampleRate: number                  // 采样率
  channels: number                    // 声道数
  // 裁剪范围（秒）
  cropStart: number
  cropEnd: number
  // 去杂音参数
  denoise: boolean                    // 是否启用去杂音
  denoiseIntensity: number            // 强度 0-100，越大滤波越激进
  // 音量参数
  volumeMode: 'auto' | 'manual'       // auto=统一到目标峰值，manual=手动倍率
  volumeManual: number                // 手动音量 0-200，100=原音量
  // 处理结果
  processedBuffer: AudioBuffer | null
  processedBlob: Blob | null
  processedUrl: string                // 处理结果的 ObjectURL，供 <audio> 预览
  processedSize: number
  // UI 状态
  isPlaying: boolean                  // 是否正在试听
  isLoading: boolean                   // 是否正在解码
  isProcessing: boolean               // 是否正在处理
  isDraggingStart: boolean            // 是否正在拖动起始手柄
  isDraggingEnd: boolean              // 是否正在拖动结束手柄
  previewTime: number                 // 试听当前播放位置（秒），用于进度条显示与定位
  // 分割（提取选区）功能
  showSplitUI: boolean                // 是否显示分割界面
  splitStart: number                  // 选区起点（秒，黄条·头）
  splitEnd: number                    // 选区终点（秒，黄条·尾）
  isDraggingSplitStart: boolean       // 是否正在拖动头黄条
  isDraggingSplitEnd: boolean         // 是否正在拖动尾黄条
}

// ============ 状态 ============
const audioList = ref<AudioItem[]>([])
const fileInput = ref<HTMLInputElement | null>(null)

// 全局设置
const targetPeak = ref(0.9)           // 统一目标峰值（0-1），0.9 ≈ -1dB
const outputFormat = ref<'wav' | 'mp3'>('wav')

// 共享 AudioContext：用于解码文件和创建新 Buffer
// 整个组件生命周期内复用，避免反复创建/关闭 ctx 的开销
// 关键问题：AudioContext 创建后默认处于 suspended 状态，需用户交互后 resume
// 否则 decodeAudioData 在某些浏览器中会挂起，导致"解析中"一直不结束
// 修复：在每次解码前显式 resume ctx，并用 tryResume 异步等待
let audioCtx: AudioContext | null = null
function getAudioCtx(): AudioContext {
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new AudioContext()
  }
  return audioCtx
}

// 确保 AudioContext 处于 running 状态
// 关键修复：之前未在解码前 resume，导致 ctx 处于 suspended 时 decodeAudioData 挂起
// 用户操作界面（任何点击）才会触发浏览器自动 resume，这就是"操作后才加载完"的原因
// 彻底修复：① 在用户手势同步上下文中预热 ctx（warmupAudioCtx）
//         ② ensureCtxRunning 加入状态验证 + 不再静默吞错
//         ③ decodeAudioData 加超时保护，避免无限挂起
async function ensureCtxRunning(): Promise<AudioContext> {
  const ctx = getAudioCtx()
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume()
      // 等待最多 1 秒验证 ctx 真正进入 running 状态
      // 注意：TypeScript 会把 ctx.state 收窄为 'suspended'，resume() 后需重新读取状态
      // 用 as AudioContextState 解除收窄，让比较合法
      for (let i = 0; i < 10; i++) {
        if ((ctx.state as AudioContextState) === 'running') return ctx
        await new Promise(r => setTimeout(r, 100))
      }
      // 仍未 running，抛错让上层处理（不要再静默吞掉）
      throw new Error('AudioContext 未启动，请点击页面后重试')
    } catch (e) {
      // 重新抛出，让 handleFilesUpload 的 catch 能感知到并重置 isLoading
      throw e
    }
  }
  return ctx
}

// 用户手势同步预热 AudioContext（不要 await，让浏览器在 user gesture 上下文中处理 resume）
// 关键：浏览器要求 AudioContext 在 user gesture 同步调用栈中创建/resume
// <input type="file"> 的 change 事件触发时 user activation 已消耗，导致 ctx 处于 suspended
// 在 UploadZone/reupload 按钮的 click 事件中同步调用本函数，可提前 warm up ctx
function warmupAudioCtx() {
  const ctx = getAudioCtx()
  if (ctx.state === 'suspended') {
    // 不 await，让 resume 在 user gesture 上下文中异步进行
    ctx.resume().catch(() => {})
  }
}

// 带超时保护的 decodeAudioData
// 关键：ctx 处于 suspended 时 decodeAudioData 会无限挂起（不 resolve 也不 reject）
// 加超时兜底，让用户看到明确错误而不是无限等待
async function decodeAudioDataSafe(ctx: AudioContext, buffer: ArrayBuffer, timeoutMs = 15000): Promise<AudioBuffer> {
  let timer: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('音频解码超时，请检查文件是否损坏或点击页面后重试')), timeoutMs)
  })
  try {
    // decodeAudioData 会 detach ArrayBuffer，所以用 Promise.race 时不会真正 detach（race 只取首个完成的）
    // 但如果 decodeAudioData 先完成，它会 detach buffer（这是正常的，我们不再需要它）
    return await Promise.race([
      ctx.decodeAudioData(buffer),
      timeoutPromise
    ])
  } finally {
    clearTimeout(timer!)
  }
}

// ============ 工具函数 ============
// 字节大小格式化
function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + ' KB'
  return (bytes / 1024 / 1024).toFixed(2) + ' MB'
}

// 时间格式化（分:秒.毫秒）
function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '00:00.000'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  const ms = Math.floor((seconds - Math.floor(seconds)) * 1000)
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`
}

// 生成唯一 ID（用于 v-for key 和 canvas DOM id）
function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2, 5)
}

// ============ 文件上传 ============
// 处理上传：逐个解码文件并填充 audioList
async function handleFilesUpload(files: FileList | null) {
  if (!files || !files.length) return
  loading(true, '正在解码音频文件...')

  for (const file of Array.from(files)) {
    // 仅接受音频文件（按 MIME 类型和扩展名双重判断）
    const isAudio = file.type.startsWith('audio/') ||
      /\.(mp3|wav|ogg|m4a|aac|flac|wma)$/i.test(file.name)
    if (!isAudio) {
      toast(`跳过非音频文件：${file.name}`, 'warning')
      continue
    }

    // 创建音频项并加入列表（先标记为 loading，解码完成后填充数据）
    const item: AudioItem = {
      id: generateId(),
      file,
      name: file.name.replace(/\.[^.]+$/, ''),
      format: (file.name.split('.').pop() || 'wav').toLowerCase(),
      audioBuffer: null,
      duration: 0,
      size: file.size,
      sampleRate: 0,
      channels: 0,
      cropStart: 0,
      cropEnd: 0,
      denoise: false,
      denoiseIntensity: 50,
      volumeMode: 'auto',
      volumeManual: 100,
      processedBuffer: null,
      processedBlob: null,
      processedUrl: '',
      processedSize: 0,
      isPlaying: false,
      isLoading: true,
      isProcessing: false,
      isDraggingStart: false,
      isDraggingEnd: false,
      previewTime: 0,
      showSplitUI: false,
      splitStart: 0,
      splitEnd: 0,
      isDraggingSplitStart: false,
      isDraggingSplitEnd: false,
    }

    audioList.value.push(item)
    // 关键修复：push 后通过数组索引取回 reactive proxy
    // Vue 3 reactive 数组对 push 进来的原始对象采用惰性转换，
    // 直接修改 item.xxx 不触发响应式（item 仍是原始对象，不是 proxy）。
    // 必须通过 audioList.value[idx] 取回 proxy，对 proxy 的赋值才会触发视图更新。
    const proxy = audioList.value[audioList.value.length - 1]

    try {
      // 读取文件为 ArrayBuffer 并解码
      const arrayBuffer = await file.arrayBuffer()
      // 关键修复：解码前显式 resume ctx，避免 suspended 状态下 decodeAudioData 挂起
      // 这就是"上传新音频一直显示解析中，操作界面后才完成"的原因
      const ctx = await ensureCtxRunning()
      // 使用带超时保护的 decodeAudioDataSafe，避免 ctx 异常时无限挂起
      const audioBuffer = await decodeAudioDataSafe(ctx, arrayBuffer)
      // 防御性检查：解码结果有效性
      if (!audioBuffer || audioBuffer.numberOfChannels === 0 || audioBuffer.length === 0) {
        throw new Error('解码结果为空，文件可能损坏')
      }

      // 填充解码结果（通过 proxy 触发响应式更新）
      proxy.audioBuffer = audioBuffer
      proxy.duration = audioBuffer.duration
      proxy.sampleRate = audioBuffer.sampleRate
      proxy.channels = audioBuffer.numberOfChannels
      proxy.cropStart = 0
      proxy.cropEnd = audioBuffer.duration
      proxy.isLoading = false

      // 等待 DOM 更新和布局完成后再绘制波形
      await nextTick()
      // 使用 requestAnimationFrame 确保浏览器已完成布局计算
      requestAnimationFrame(() => drawWaveform(proxy))

      setStatus(`已加载：${file.name}（${formatTime(audioBuffer.duration)}）`)
    } catch (e) {
      toast(`解码失败：${file.name} - ${(e as Error).message}`, 'error')
      // 显式重置 isLoading（通过 proxy 触发响应式更新）
      proxy.isLoading = false
      // 移除解码失败的项
      const idx = audioList.value.findIndex(a => a.id === item.id)
      if (idx >= 0) audioList.value.splice(idx, 1)
    }
  }

  loading(false)
}

// 重新上传按钮：打开文件选择器
function reupload() {
  if (fileInput.value) {
    fileInput.value.value = ''
    fileInput.value.click()
  }
}

// 删除单个音频项
function removeAudio(id: string) {
  const idx = audioList.value.findIndex(a => a.id === id)
  if (idx >= 0) {
    const item = audioList.value[idx]
    // 释放 ObjectURL 避免内存泄漏
    if (item.processedUrl) URL.revokeObjectURL(item.processedUrl)
    audioList.value.splice(idx, 1)
    setStatus('已删除音频')
  }
}

// 清空全部
function clearAll() {
  audioList.value.forEach(a => {
    if (a.processedUrl) URL.revokeObjectURL(a.processedUrl)
  })
  audioList.value = []
  setStatus('已清空所有音频')
}

// ============ 波形绘制 ============
// 在 canvas 上绘制波形：选中区域为绿色，未选中区域为灰色
function drawWaveform(item: AudioItem) {
  if (!item.audioBuffer) return
  // 通过 id 查找对应的 canvas 元素
  const canvas = document.getElementById(`waveform-${item.id}`) as HTMLCanvasElement | null
  if (!canvas) return

  // 设置 canvas 内部分辨率匹配显示尺寸（不使用 DPR 缩放，保持简单）
  const rect = canvas.getBoundingClientRect()
  canvas.width = Math.max(1, Math.floor(rect.width))
  canvas.height = Math.max(1, Math.floor(rect.height))

  const ctx = canvas.getContext('2d')!
  const width = canvas.width
  const height = canvas.height
  const data = item.audioBuffer.getChannelData(0)
  // 每个像素列覆盖的样本数
  const step = Math.max(1, Math.floor(data.length / width))

  // 计算裁剪区域在画布上的 x 坐标
  const cropStartX = item.duration > 0 ? (item.cropStart / item.duration) * width : 0
  const cropEndX = item.duration > 0 ? (item.cropEnd / item.duration) * width : width

  // 先清空背景
  ctx.fillStyle = '#0e0e14'
  ctx.fillRect(0, 0, width, height)

  // 绘制中线
  ctx.fillStyle = '#1e1e2e'
  ctx.fillRect(0, height / 2, width, 1)

  // 绘制波形（未选中区域用灰色，选中区域用绿色）
  for (let x = 0; x < width; x++) {
    // 计算该列的样本范围最小/最大值
    let min = 1, max = -1
    const startIdx = x * step
    for (let j = 0; j < step; j++) {
      const v = data[startIdx + j] || 0
      if (v < min) min = v
      if (v > max) max = v
    }
    // 根据是否在选中区域选择颜色
    const inSelection = x >= cropStartX && x <= cropEndX
    ctx.fillStyle = inSelection ? '#00d4aa' : '#3a3a4e'
    // 绘制垂直条
    ctx.fillRect(x, (1 + min) * height / 2, 1, Math.max(1, (max - min) * height / 2))
  }

  // 分割模式：绘制两条黄条（头/尾）及中间选区高亮
  if (item.showSplitUI && item.duration > 0) {
    const selStartX = (item.splitStart / item.duration) * width
    const selEndX = (item.splitEnd / item.duration) * width
    // 中间选区半透明黄
    ctx.fillStyle = 'rgba(245, 166, 35, 0.18)'
    ctx.fillRect(selStartX, 0, Math.max(1, selEndX - selStartX), height)
    // 头、尾黄条（实线）
    ctx.strokeStyle = '#f5a623'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(selStartX, 0); ctx.lineTo(selStartX, height)
    ctx.moveTo(selEndX, 0); ctx.lineTo(selEndX, height)
    ctx.stroke()
  }
}

// 输入框修改裁剪范围后重绘波形
function redrawWaveform(item: AudioItem) {
  drawWaveform(item)
}

// ============ 裁剪拖动 ============
// 关键设计：在 mousedown 时立即捕获 canvas 父容器的 rect（闭包保存）
// 避免在 mousemove 事件中 e.currentTarget 已为 null 的问题
function onWaveformMouseDown(e: MouseEvent, item: AudioItem, handle: 'start' | 'end') {
  e.stopPropagation()
  e.preventDefault()
  // 标记拖动状态（用于 UI 高亮）
  if (handle === 'start') item.isDraggingStart = true
  else item.isDraggingEnd = true

  // 获取手柄的父元素（即包裹 canvas 和手柄的 relative 容器）的 rect
  const container = (e.currentTarget as HTMLElement).parentElement as HTMLElement
  if (!container) return
  const rect = container.getBoundingClientRect()

  // mousemove 回调：根据鼠标位置更新裁剪范围
  const onMove = (ev: MouseEvent) => {
    if (!item.audioBuffer || item.duration <= 0) return
    // 计算鼠标在容器中的相对位置（0-1）
    const percent = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
    const time = percent * item.duration
    if (handle === 'start') {
      // 起始手柄：不能超过结束手柄前 0.1 秒
      item.cropStart = Math.max(0, Math.min(item.cropEnd - 0.1, time))
    } else {
      // 结束手柄：不能早于起始手柄后 0.1 秒
      item.cropEnd = Math.min(item.duration, Math.max(item.cropStart + 0.1, time))
    }
    // 重绘波形以实时反映裁剪范围
    drawWaveform(item)
  }

  // mouseup 回调：清理拖动状态和事件监听
  const onUp = () => {
    item.isDraggingStart = false
    item.isDraggingEnd = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

// ============ 分割选区黄条拖动 ============
// 头/尾黄条拖动逻辑与裁剪手柄类似：mousedown 时捕获容器 rect，mousemove 更新选区
function onSplitHandleMouseDown(e: MouseEvent, item: AudioItem, which: 'start' | 'end') {
  e.stopPropagation()
  e.preventDefault()
  if (which === 'start') item.isDraggingSplitStart = true
  else item.isDraggingSplitEnd = true
  // 捕获波形图容器的 rect（闭包保存，避免 mousemove 中 currentTarget 为 null）
  const container = (e.currentTarget as HTMLElement).parentElement as HTMLElement
  if (!container) return
  const rect = container.getBoundingClientRect()
  const MIN_GAP = 0.05 // 头尾最小间距，保证不越界

  const onMove = (ev: MouseEvent) => {
    if (!item.audioBuffer || item.duration <= 0) return
    // 计算鼠标在容器中的相对位置（0-1）
    const percent = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
    const time = percent * item.duration
    if (which === 'start') {
      // 头：不能越界到尾之后（留 MIN_GAP）
      item.splitStart = Math.max(0, Math.min(item.splitEnd - MIN_GAP, time))
    } else {
      // 尾：不能越界到头之前（留 MIN_GAP）
      item.splitEnd = Math.min(item.duration, Math.max(item.splitStart + MIN_GAP, time))
    }
    drawWaveform(item)
  }

  const onUp = () => {
    item.isDraggingSplitStart = false
    item.isDraggingSplitEnd = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

// ============ 分割（提取选区）音频 ============
// 把两个黄条（splitStart / splitEnd）之间的音频复制下来，作为新片段放到当前音频下方
// 原音频保留，仅新增 1 个片段（不是一分为二）
async function splitAudio(item: AudioItem) {
  if (!item.audioBuffer) {
    toast('音频未加载', 'warning')
    return
  }
  // 取选区（兼容头尾顺序颠倒的情况）
  const start = Math.min(item.splitStart, item.splitEnd)
  const end = Math.max(item.splitStart, item.splitEnd)
  if (end - start < 0.05) {
    toast('选区太短，请拉开两条黄条', 'warning')
    return
  }

  loading(true, '正在提取选区...')
  try {
    const ctx = getAudioCtx()
    if (ctx.state === 'suspended') {
      try { await ctx.resume() } catch {}
    }

    // 复制两个黄条之间的音频（基于原始 audioBuffer，新建 buffer，不改动原数据）
    const segBuffer = cropBuffer(item.audioBuffer, start, end, ctx)

    // 新片段 AudioItem（继承处理参数，便于后续加工）
    const segNameSuffix = audioList.value.filter(a => a.name.startsWith(item.name + '_seg')).length + 1
    const seg: AudioItem = {
      id: generateId(),
      // 关键修复：新片段的 file 必须是「自身选区」的音频，而非原始文件。
      // 否则任何基于 file 的播放都会从原始音频开头开始，重现"从头分割"问题。
      file: new File([encodeAudioBufferToWav(segBuffer)], `${item.name}_seg${segNameSuffix}.wav`, { type: 'audio/wav' }),
      name: `${item.name}_seg${segNameSuffix}`,
      format: item.format,
      audioBuffer: segBuffer,
      duration: segBuffer.duration,
      size: item.size,                    // 原始文件大小（仅供参考）
      sampleRate: segBuffer.sampleRate,
      channels: segBuffer.numberOfChannels,
      cropStart: 0,
      cropEnd: segBuffer.duration,
      // 继承处理参数
      denoise: item.denoise,
      denoiseIntensity: item.denoiseIntensity,
      volumeMode: item.volumeMode,
      volumeManual: item.volumeManual,
      processedBuffer: null,
      processedBlob: null,
      processedUrl: '',
      processedSize: 0,
      isPlaying: false,
      isLoading: false,
      isProcessing: false,
      isDraggingStart: false,
      isDraggingEnd: false,
      previewTime: 0,
      showSplitUI: false,
      splitStart: 0,
      splitEnd: segBuffer.duration,
      isDraggingSplitStart: false,
      isDraggingSplitEnd: false,
    }

    const idx = audioList.value.findIndex(a => a.id === item.id)
    if (idx < 0) {
      toast('找不到原音频', 'error')
      return
    }
    // 原音频保留不动；关闭其分割面板，避免与新片段混淆
    item.showSplitUI = false
    // 在原项下方（其后）插入提取出的片段
    audioList.value.splice(idx + 1, 0, seg)

    toast(`已提取选区（${formatTime(start)} → ${formatTime(end)}），片段已放到原音频下方`, 'success')
    setStatus(`已提取选区片段`)

    // 等待 DOM 更新后绘制新片段的波形
    await nextTick()
    requestAnimationFrame(() => drawWaveform(seg))
  } catch (e) {
    toast('提取失败：' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// 切换分割 UI 显示（点击「分割」按钮时调用）
function toggleSplitUI(item: AudioItem) {
  if (!item.audioBuffer) {
    toast('音频未加载', 'warning')
    return
  }
  item.showSplitUI = !item.showSplitUI
  // 首次打开：默认选区为中间一段（两端都在中间，明确"框选"而非默认从头到尾，避免只拖一端误以为从头）
  if (item.showSplitUI && item.splitStart <= 0 && item.splitEnd <= 0) {
    const mid = item.duration / 2
    const half = Math.min(item.duration / 2 - 0.05, 5) // 半段，或最多 ±5s
    item.splitStart = Math.max(0, mid - half)
    item.splitEnd = Math.min(item.duration, mid + half)
  }
  drawWaveform(item)
}


// 用于试听的 audio 元素（单例，避免多个并行播放）
let previewAudioEl: HTMLAudioElement | null = null
let previewItem: AudioItem | null = null  // 当前正在试听的 item
let previewBlobUrl: string | null = null // 当前试听 ObjectURL（基于 item.audioBuffer 编码，便于释放）
let previewTimeUpdateHandler: (() => void) | null = null
const isPlayingSelection = ref(false)  // 是否正在播放"分割选区"预览（用于按钮文案切换）

// 行内重命名：同一时刻仅一个 item 处于编辑态
const renamingId = ref<string | null>(null)
const renameDraft = ref('')
function startRename(item: AudioItem) {
  renameDraft.value = item.name
  renamingId.value = item.id
  nextTick(() => {
    const el = document.getElementById('rename-' + item.id) as HTMLInputElement | null
    if (el) { el.focus(); el.select() }
  })
}
function commitRename(item: AudioItem) {
  const v = renameDraft.value.trim()
  if (v) item.name = v
  renamingId.value = null
}
function cancelRename() {
  renamingId.value = null
}

// 试听选中片段：从 cropStart 播放到 cropEnd
function previewAudio(item: AudioItem) {
  if (!item.audioBuffer) return

  // 若有正在播放的，先停止
  stopPreview(previewItem)

  // 创建 audio 元素（首次使用时）
  if (!previewAudioEl) {
    previewAudioEl = new Audio()
  }

  // 关键修复：用「当前 item 自身的 audioBuffer」编码成 WAV 来播放，
  // 而不是直接播放原始文件。否则像「分割提取物」这种新片段，其 file 仍指向原始音频，
  // 预览会从文件开头（0 秒）播放，造成「又从头分割了」的错觉。
  previewBlobUrl = URL.createObjectURL(encodeAudioBufferToWav(item.audioBuffer))
  previewAudioEl.src = previewBlobUrl
  previewItem = item

  // 监听 timeupdate：更新进度条 + 到达 cropEnd 时自动停止
  const onTimeUpdate = () => {
    if (!previewAudioEl || !previewItem) return
    // 实时更新试听进度（用于进度条显示）
    previewItem.previewTime = previewAudioEl.currentTime
    if (previewAudioEl.currentTime >= previewItem.cropEnd) {
      previewAudioEl.pause()
      previewItem.isPlaying = false
      // 回到裁剪起始位置，进度条归位
      previewItem.previewTime = previewItem.cropStart
      // 清理事件
      if (previewTimeUpdateHandler) {
        previewAudioEl.removeEventListener('timeupdate', previewTimeUpdateHandler)
        previewTimeUpdateHandler = null
      }
      // 释放 ObjectURL
      if (previewAudioEl.src.startsWith('blob:')) {
        URL.revokeObjectURL(previewAudioEl.src)
      }
      previewItem = null
    }
  }
  previewTimeUpdateHandler = onTimeUpdate
  previewAudioEl.addEventListener('timeupdate', onTimeUpdate)

  // 跳到起始位置并播放
  previewAudioEl.currentTime = item.cropStart
  item.previewTime = item.cropStart
  previewAudioEl.play().catch(() => {
    toast('播放失败，请检查音频格式', 'error')
    item.isPlaying = false
  })
  isPlayingSelection.value = false
  item.isPlaying = true
}

// 停止试听
function stopPreview(_item?: AudioItem | null) {
  if (!previewAudioEl) return
  previewAudioEl.pause()
  if (previewItem) {
    previewItem.isPlaying = false
    // 进度条回到裁剪起始位置
    previewItem.previewTime = previewItem.cropStart
  }
  if (previewTimeUpdateHandler) {
    previewAudioEl.removeEventListener('timeupdate', previewTimeUpdateHandler)
    previewTimeUpdateHandler = null
  }
  if (previewBlobUrl) {
    URL.revokeObjectURL(previewBlobUrl)
    previewBlobUrl = null
  }
  previewAudioEl.src = ''
  previewItem = null
}

// 在分割模式下，直接预览播放黄条选区（splitStart ~ splitEnd）的音频（不改动原数据）
function playSelectionPreview(item: AudioItem) {
  if (!item.audioBuffer) return
  // 正在播放选区 → 停止
  if (isPlayingSelection.value) {
    stopPreview(item)
    item.previewTime = item.splitStart
    isPlayingSelection.value = false
    return
  }
  // 先停掉其它试听（裁剪区试听等），再用单例 audio 播放选区
  stopPreview(previewItem)
  if (!previewAudioEl) previewAudioEl = new Audio()
  previewAudioEl.src = URL.createObjectURL(item.file)
  previewBlobUrl = previewAudioEl.src
  previewItem = item
  const onTimeUpdate = () => {
    if (!previewAudioEl || !previewItem) return
    previewItem.previewTime = previewAudioEl.currentTime
    if (previewAudioEl.currentTime >= item.splitEnd) {
      previewAudioEl.pause()
      previewItem.isPlaying = false
      previewItem.previewTime = item.splitStart
      if (previewTimeUpdateHandler) {
        previewAudioEl.removeEventListener('timeupdate', previewTimeUpdateHandler)
        previewTimeUpdateHandler = null
      }
      if (previewAudioEl.src.startsWith('blob:')) URL.revokeObjectURL(previewAudioEl.src)
      isPlayingSelection.value = false
      previewItem = null
    }
  }
  previewTimeUpdateHandler = onTimeUpdate
  previewAudioEl.addEventListener('timeupdate', onTimeUpdate)
  previewAudioEl.currentTime = item.splitStart
  item.previewTime = item.splitStart
  previewAudioEl.play().catch(() => {
    toast('播放失败，请检查音频格式', 'error')
    item.isPlaying = false
    isPlayingSelection.value = false
  })
  isPlayingSelection.value = true
  item.isPlaying = true
}

// 试听进度条点击定位：将点击位置映射到裁剪范围内的时间点并跳转
function seekPreview(item: AudioItem, e: MouseEvent) {
  if (!item.audioBuffer || item.duration <= 0) return
  // 仅在正在试听时允许定位（否则只是预览，无需跳转）
  if (!item.isPlaying || !previewAudioEl || previewItem !== item) return
  const bar = e.currentTarget as HTMLElement
  const rect = bar.getBoundingClientRect()
  const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
  const time = percent * item.duration
  // 限制在裁剪范围内
  const clamped = Math.max(item.cropStart, Math.min(item.cropEnd, time))
  item.previewTime = clamped
  previewAudioEl.currentTime = clamped
}


// ============ 音频处理核心 ============

// 计算音频峰值幅度（用于音量统一）
function calculatePeak(buffer: AudioBuffer): number {
  let peak = 0
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i])
      if (v > peak) peak = v
    }
  }
  return peak
}

// 裁剪音频缓冲：从 startTime 到 endTime
function cropBuffer(buffer: AudioBuffer, startTime: number, endTime: number, ctx: AudioContext): AudioBuffer {
  const sampleRate = buffer.sampleRate
  const startSample = Math.floor(startTime * sampleRate)
  const endSample = Math.floor(endTime * sampleRate)
  const length = Math.max(1, endSample - startSample)
  // 创建新的 AudioBuffer 容纳裁剪后的样本
  const newBuffer = ctx.createBuffer(buffer.numberOfChannels, length, sampleRate)
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const oldData = buffer.getChannelData(c)
    const newData = newBuffer.getChannelData(c)
    // 逐样本复制
    for (let i = 0; i < length; i++) {
      newData[i] = oldData[startSample + i]
    }
  }
  return newBuffer
}

// 去杂音处理：高通滤波（去低频隆隆声）+ 低通滤波（去高频嘶嘶声）+ 平滑噪声门限
async function applyDenoise(buffer: AudioBuffer, intensity: number, ctx: AudioContext): Promise<AudioBuffer> {
  // 使用 OfflineAudioContext 进行离线渲染（不实时播放）
  const offlineCtx = new OfflineAudioContext(
    buffer.numberOfChannels,
    buffer.length,
    buffer.sampleRate
  )

  const source = offlineCtx.createBufferSource()
  source.buffer = buffer

  // 高通滤波：去除 80-200Hz 以下的低频隆隆声（强度越大截止频率越高）
  const highpass = offlineCtx.createBiquadFilter()
  highpass.type = 'highpass'
  highpass.frequency.value = 80 + (intensity / 100) * 120

  // 低通滤波：去除 8000-12000Hz 以上的高频嘶嘶声（强度越大截止频率越低）
  const lowpass = offlineCtx.createBiquadFilter()
  lowpass.type = 'lowpass'
  lowpass.frequency.value = 12000 - (intensity / 100) * 4000

  // 连接节点：source -> highpass -> lowpass -> destination
  source.connect(highpass)
  highpass.connect(lowpass)
  lowpass.connect(offlineCtx.destination)
  source.start()

  // 渲染滤波后的音频
  const filteredBuffer = await offlineCtx.startRendering()

  // 平滑噪声门限：手动处理样本，避免硬门限产生的咔嗒声
  // 阈值：强度越大，门限越严（更容易消音）
  const threshold = 0.04 - (intensity / 100) * 0.03  // 0.01-0.04
  const newBuffer = ctx.createBuffer(filteredBuffer.numberOfChannels, filteredBuffer.length, filteredBuffer.sampleRate)

  for (let c = 0; c < filteredBuffer.numberOfChannels; c++) {
    const oldData = filteredBuffer.getChannelData(c)
    const newData = newBuffer.getChannelData(c)

    // 使用包络跟随器实现平滑门限
    const attackSamples = Math.floor(filteredBuffer.sampleRate * 0.005)   // 5ms 攻击
    const releaseSamples = Math.floor(filteredBuffer.sampleRate * 0.05)   // 50ms 释放
    let envelope = 0
    let samplesSinceAbove = 0
    let gateOpen = false

    for (let i = 0; i < oldData.length; i++) {
      const v = Math.abs(oldData[i])

      // 检测是否超过门限阈值
      if (v > threshold) {
        gateOpen = true
        samplesSinceAbove = 0
      } else {
        samplesSinceAbove++
        // 低于阈值持续 0.1 秒才关闭门限（避免短暂静音切断）
        if (samplesSinceAbove > filteredBuffer.sampleRate * 0.1) {
          gateOpen = false
        }
      }

      // 平滑包络：开时快速上升，关时缓慢下降
      const target = gateOpen ? 1 : 0
      const rate = target > envelope ? 1 / attackSamples : 1 / releaseSamples
      envelope += (target - envelope) * rate

      newData[i] = oldData[i] * envelope
    }
  }

  return newBuffer
}

// 应用音量增益
function applyVolume(buffer: AudioBuffer, gain: number, ctx: AudioContext): AudioBuffer {
  const newBuffer = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate)
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const oldData = buffer.getChannelData(c)
    const newData = newBuffer.getChannelData(c)
    for (let i = 0; i < oldData.length; i++) {
      // 限幅到 [-1, 1] 避免削波失真
      newData[i] = Math.max(-1, Math.min(1, oldData[i] * gain))
    }
  }
  return newBuffer
}

// 处理单个音频：裁剪 → 去杂音 → 音量调整 → 编码
async function processAudio(item: AudioItem): Promise<void> {
  if (!item.audioBuffer) {
    toast('音频未加载', 'warning')
    return
  }

  item.isProcessing = true
  const ctx = getAudioCtx()

  // 确保音频上下文处于运行状态（某些浏览器需要用户交互后才能解锁）
  if (ctx.state === 'suspended') {
    try { await ctx.resume() } catch {}
  }

  try {
    let buffer = item.audioBuffer

    // 1. 裁剪（仅当裁剪范围不等于全长时才执行）
    if (item.cropStart > 0 || item.cropEnd < item.duration - 0.001) {
      buffer = cropBuffer(buffer, item.cropStart, item.cropEnd, ctx)
    }

    // 2. 去杂音
    if (item.denoise) {
      buffer = await applyDenoise(buffer, item.denoiseIntensity, ctx)
    }

    // 3. 音量调整
    if (item.volumeMode === 'auto') {
      // 自动统一音量：计算当前峰值，调整增益到目标峰值
      const peak = calculatePeak(buffer)
      if (peak > 0) {
        const gain = targetPeak.value / peak
        buffer = applyVolume(buffer, gain, ctx)
      }
    } else {
      // 手动音量：直接按百分比应用增益
      const gain = item.volumeManual / 100
      if (Math.abs(gain - 1) > 0.001) {
        buffer = applyVolume(buffer, gain, ctx)
      }
    }

    item.processedBuffer = buffer

    // 4. 编码为目标格式
    let blob: Blob
    if (outputFormat.value === 'mp3') {
      // MP3 需要先加载 lamejs
      const ok = await loadLamejs()
      if (ok) {
        blob = encodeAudioBufferToMp3(buffer, 128)
      } else {
        toast('MP3 编码库加载失败，回退为 WAV', 'warning')
        blob = encodeAudioBufferToWav(buffer)
      }
    } else {
      blob = encodeAudioBufferToWav(buffer)
    }

    // 清理旧的 ObjectURL，避免内存泄漏
    if (item.processedUrl) URL.revokeObjectURL(item.processedUrl)
    item.processedBlob = blob
    item.processedUrl = URL.createObjectURL(blob)
    item.processedSize = blob.size

    toast(`处理完成：${item.name}（${formatBytes(blob.size)}）`, 'success')
  } catch (e) {
    toast(`处理失败：${item.name} - ${(e as Error).message}`, 'error')
  } finally {
    item.isProcessing = false
  }
}

// 批量处理所有音频
async function processAll() {
  if (!audioList.value.length) {
    toast('请先上传音频文件', 'warning')
    return
  }

  loading(true, '正在批量处理音频...')
  setStatus('开始批量处理...')

  let successCount = 0
  let failCount = 0

  // 逐个处理（避免并发占用过多内存）
  for (let i = 0; i < audioList.value.length; i++) {
    const item = audioList.value[i]
    setStatus(`正在处理 ${i + 1}/${audioList.value.length}：${item.name}`)
    try {
      await processAudio(item)
      successCount++
    } catch {
      failCount++
    }
    // 让出事件循环，避免阻塞 UI
    await new Promise(r => setTimeout(r, 0))
  }

  loading(false)
  setStatus(`批量处理完成：成功 ${successCount} 个，失败 ${failCount} 个`)
  toast(`处理完成：${successCount} 成功，${failCount} 失败`, successCount > 0 ? 'success' : 'error')
}

// ============ MP3 编码（动态加载 lamejs）============
let lamejsLoaded: boolean | null = null

// 动态加载 lamejs 库（CDN）
async function loadLamejs(): Promise<boolean> {
  if (lamejsLoaded === true) return true
  if (lamejsLoaded === false) return false
  try {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = 'https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('CDN 加载失败'))
      document.head.appendChild(script)
      // 超时保护（10 秒）
      setTimeout(() => reject(new Error('加载超时')), 10000)
    })
    lamejsLoaded = (typeof (window as any).lamejs !== 'undefined')
    return lamejsLoaded
  } catch {
    lamejsLoaded = false
    return false
  }
}

// 用 lamejs 将 AudioBuffer 编码为 MP3 Blob
function encodeAudioBufferToMp3(buffer: AudioBuffer, kbps = 128): Blob {
  const lamejs = (window as any).lamejs
  const mp3encoder = new lamejs.Mp3Encoder(buffer.numberOfChannels, buffer.sampleRate, kbps)
  const samplesL = buffer.getChannelData(0)
  // Float32 → Int16 转换
  const int16L = new Int16Array(samplesL.length)
  for (let i = 0; i < samplesL.length; i++) {
    const s = Math.max(-1, Math.min(1, samplesL[i]))
    int16L[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  const mp3Data: Uint8Array[] = []
  const blockSize = 1152  // MP3 帧大小
  for (let i = 0; i < int16L.length; i += blockSize) {
    const chunk = int16L.subarray(i, i + blockSize)
    const mp3buf = mp3encoder.encodeBuffer(chunk)
    if (mp3buf.length > 0) mp3Data.push(new Uint8Array(mp3buf))
  }
  const end = mp3encoder.flush()
  if (end.length > 0) mp3Data.push(new Uint8Array(end))
  // 合并所有 MP3 数据块
  const total = mp3Data.reduce((s, a) => s + a.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of mp3Data) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return new Blob([result], { type: 'audio/mp3' })
}

// 将 AudioBuffer 编码为 16-bit PCM WAV Blob
function encodeAudioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const numFrames = buffer.length
  const bitsPerSample = 16
  const bytesPerSample = bitsPerSample / 8
  const blockAlign = numChannels * bytesPerSample
  const dataSize = numFrames * blockAlign
  const bufferSize = 44 + dataSize  // 44 字节 WAV 头

  const arrayBuffer = new ArrayBuffer(bufferSize)
  const view = new DataView(arrayBuffer)

  // 写入 WAV 文件头
  writeString(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(view, 8, 'WAVE')
  writeString(view, 12, 'fmt ')
  view.setUint32(16, 16, true)             // fmt 块大小
  view.setUint16(20, 1, true)              // PCM 格式
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)  // 字节率
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeString(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  // 写入交错样本数据
  const channels: Float32Array[] = []
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c))
  }
  let offset = 44
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]))
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
      offset += 2
    }
  }
  return new Blob([arrayBuffer], { type: 'audio/wav' })
}

// 在 DataView 中写入字符串
function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}

// ============ 下载 ============
// 下载单个已处理音频
function downloadOne(item: AudioItem) {
  if (!item.processedBlob) {
    toast('请先处理该音频', 'warning')
    return
  }
  const filename = `${item.name}_processed.${outputFormat.value}`
  saveAs(item.processedBlob, filename)
  toast(`已下载：${filename}`, 'success')
}

// 打包下载所有已处理音频（单结果直接下载，多结果打包 ZIP，与视频转音频批量下载行为一致）
async function downloadAllZip() {
  const processed = audioList.value.filter(a => a.processedBlob)
  if (!processed.length) {
    toast('没有已处理的音频', 'warning')
    return
  }

  // 只有一个结果时直接下载，免去解压步骤
  if (processed.length === 1) {
    const item = processed[0]
    const filename = `${item.name}_processed.${outputFormat.value}`
    saveAs(item.processedBlob!, filename)
    toast(`已下载：${filename}`, 'success')
    return
  }

  loading(true, '正在打包下载...')
  try {
    // 动态导入 JSZip
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()

    // 将每个音频加入 ZIP
    for (const item of processed) {
      const filename = `${item.name}_processed.${outputFormat.value}`
      zip.file(filename, item.processedBlob!)
    }

    // 生成 ZIP 并下载
    const blob = await zip.generateAsync({ type: 'blob' })
    saveAs(blob, `audio_processed_${Date.now()}.zip`)
    toast(`已打包下载 ${processed.length} 个音频`, 'success')
  } catch (e) {
    toast('打包失败：' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// ============ 全局批量操作 ============
// 一键开启/关闭所有降噪
function setAllDenoise(enabled: boolean) {
  audioList.value.forEach(a => { a.denoise = enabled })
  toast(`已${enabled ? '开启' : '关闭'}所有降噪`, 'info')
}

// 一键切换所有音量模式
function setAllVolumeMode(mode: 'auto' | 'manual') {
  audioList.value.forEach(a => { a.volumeMode = mode })
  toast(`已${mode === 'auto' ? '统一音量' : '切换为手动音量'}`, 'info')
}

// ============ 计算属性 ============
const totalOriginalSize = computed(() => audioList.value.reduce((s, a) => s + a.size, 0))
const totalProcessedSize = computed(() => audioList.value.reduce((s, a) => s + a.processedSize, 0))
const processedCount = computed(() => audioList.value.filter(a => a.processedBlob).length)

// ============ 窗口大小变化重绘 ============
// 监听窗口尺寸变化，重绘所有波形以适配新尺寸
let resizeHandler: (() => void) | null = null
onMounted(() => {
  // 防抖处理：避免频繁重绘
  let resizeTimer: ReturnType<typeof setTimeout> | null = null
  resizeHandler = () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      // 仅重绘已加载完成的音频波形
      audioList.value.forEach(item => {
        if (item.audioBuffer && !item.isLoading) {
          drawWaveform(item)
        }
      })
    }, 200)
  }
  window.addEventListener('resize', resizeHandler)

  // 消费从「视频转音频」转入的待处理音频（跨页传递）
  const pending = consumePendingAudios()
  if (pending.length) {
    const dt = new DataTransfer()
    for (const f of pending) dt.items.add(f)
    handleFilesUpload(dt.files)
  }
})

// keep-alive 下切回本页只触发 onActivated（不再触发 onMounted），
// 因此在此处再次消费桥接队列，确保从视频转音频转入的音频能被接收
onActivated(() => {
  const pending = consumePendingAudios()
  if (pending.length) {
    const dt = new DataTransfer()
    for (const f of pending) dt.items.add(f)
    handleFilesUpload(dt.files)
  }
})

// ============ 清理 ============
onUnmounted(() => {
  // 移除窗口大小监听
  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler)
    resizeHandler = null
  }
  // 停止试听
  if (previewAudioEl) {
    previewAudioEl.pause()
    previewAudioEl = null
  }
  if (previewBlobUrl) {
    URL.revokeObjectURL(previewBlobUrl)
    previewBlobUrl = null
  }
  // 释放所有处理结果的 ObjectURL
  audioList.value.forEach(a => {
    if (a.processedUrl) URL.revokeObjectURL(a.processedUrl)
  })
  // 关闭共享 AudioContext
  if (audioCtx) {
    try { audioCtx.close() } catch {}
    audioCtx = null
  }
})
</script>

<template>
  <div class="flex flex-col flex-1 overflow-auto px-5 py-4">
    <!-- 页面标题与帮助按钮 -->
    <div class="flex items-center justify-between mb-4">
      <div>
        <h2 class="text-xl font-bold text-af-ink">{{ t('audioProcess') }}</h2>
        <p class="text-xs text-af-muted mt-1">音频裁剪、去杂音、多音频音量统一</p>
      </div>
      <HelpBtn text="<p><b>使用步骤</b></p><p>1. 上传一个或多个音频文件（支持 MP3/WAV/OGG/M4A 等）</p><p>2. 在每个音频卡片中拖动波形图两端的手柄设置裁剪范围</p><p>3. <b>分割功能</b>：点击「✂ 分割」按钮，拖动两条黄条（头/尾）框选片段，点击「确认分割」会把框选的片段复制一份放到原音频下方（原音频保留）</p><p>4. 按需开启「去杂音」（高通+低通滤波+平滑噪声门限）</p><p>5. 选择音量模式：自动统一（统一到目标峰值）或手动调整</p><p>6. 设置全局目标峰值（默认 90%）和输出格式（WAV/MP3）</p><p>7. 点击「全部处理」批量处理，或单个音频卡片内的「处理此音频」按钮</p><p>8. 处理完成后可单独下载或打包下载 ZIP</p>" />
    </div>

    <!-- 空状态：上传区域 -->
    <div v-if="!audioList.length" class="bg-af-surface border border-af-rule rounded-xl p-5" @click="warmupAudioCtx">
      <UploadZone
        accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac"
        multiple
        prompt="点击或拖拽音频文件到此处"
        hint="支持 MP3、WAV、OGG、M4A 等格式，可多选"
        @files="handleFilesUpload"
      />
    </div>

    <!-- 已加载音频列表 -->
    <div v-else class="flex flex-col gap-4">
      <!-- 顶部工具栏 -->
      <div class="bg-af-surface border border-af-rule rounded-xl p-3.5">
        <div class="flex items-center justify-between flex-wrap gap-3">
          <div class="flex items-center gap-2">
            <button class="btn-secondary btn-sm" @click="warmupAudioCtx(); reupload()">+ 添加音频</button>
            <button class="btn-secondary btn-sm" @click="clearAll">清空全部</button>
          </div>
          <div class="text-xs text-af-muted">
            共 {{ audioList.length }} 个音频 · 已处理 {{ processedCount }} 个
            <span v-if="totalOriginalSize > 0" class="ml-2">· 原始 {{ formatBytes(totalOriginalSize) }}</span>
            <span v-if="totalProcessedSize > 0" class="ml-1">→ 已处理 {{ formatBytes(totalProcessedSize) }}</span>
          </div>
        </div>
      </div>

      <!-- 追加上传：始终保持拖拽上传入口，便于在已加载音频后继续添加 -->
      <div class="bg-af-surface border border-af-rule rounded-xl p-3">
        <UploadZone
          accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac"
          multiple
          prompt="拖拽或点击继续添加音频"
          hint="支持 MP3、WAV、OGG、M4A 等格式，可多选"
          @files="handleFilesUpload"
        />
      </div>

      <!-- 全局设置面板 -->
      <div class="bg-af-surface border border-af-rule rounded-xl p-4">
        <div class="text-sm font-medium text-af-ink mb-3">全局设置</div>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <!-- 目标峰值（音量统一电平）-->
          <div class="form-group">
            <label class="form-label flex items-center justify-between">
              <span>目标峰值（统一）</span>
              <span class="text-xs text-af-accent font-mono">{{ (targetPeak * 100).toFixed(0) }}%</span>
            </label>
            <input v-model.number="targetPeak" type="range" min="0.1" max="1" step="0.05" class="w-full accent-af-accent h-1" />
            <div class="text-[11px] text-af-muted mt-1">所有「自动」模式的音频将统一到此峰值</div>
          </div>

          <!-- 输出格式 -->
          <div class="form-group">
            <label class="form-label">输出格式</label>
            <select v-model="outputFormat" class="form-select">
              <option value="wav">WAV（无损 PCM）</option>
              <option value="mp3">MP3（有损，需加载编码库）</option>
            </select>
            <div class="text-[11px] text-af-muted mt-1">
              <span v-if="outputFormat === 'mp3'">MP3 首次使用需从 CDN 加载 lamejs</span>
              <span v-else>WAV 无损兼容性好</span>
            </div>
          </div>

          <!-- 批量操作 -->
          <div class="form-group">
            <label class="form-label">批量操作</label>
            <div class="flex gap-2">
              <button class="btn-secondary btn-sm flex-1" @click="setAllDenoise(true)">全部降噪</button>
              <button class="btn-secondary btn-sm flex-1" @click="setAllVolumeMode('auto')">全部统一音量</button>
            </div>
          </div>
        </div>

        <!-- 处理与下载按钮 -->
        <div class="flex gap-2 mt-4 flex-wrap">
          <button class="btn-primary flex-1 min-w-[200px]" @click="processAll">
            全部处理（{{ audioList.length }} 个）
          </button>
          <button
            class="btn-secondary"
            :disabled="processedCount === 0"
            :title="processedCount === 0 ? '暂无已处理文件，请先点击「全部处理」' : `打包下载全部 ${processedCount} 个已处理音频（单个直接下载，多个打包 ZIP）`"
            @click="downloadAllZip"
          >
            打包下载 ZIP{{ processedCount > 0 ? `（${processedCount} 个）` : '' }}
          </button>
        </div>
      </div>

      <!-- 音频卡片列表 -->
      <div class="space-y-3">
        <div
          v-for="(item, idx) in audioList"
          :key="item.id"
          class="bg-af-surface border border-af-rule rounded-xl p-4"
        >
          <!-- 卡片头部：文件信息与操作按钮 -->
          <div class="flex items-center justify-between mb-3 gap-3">
            <div class="flex items-center gap-3 min-w-0 flex-1">
              <span class="text-af-accent text-lg shrink-0">🎵</span>
              <div class="min-w-0">
                <div class="text-sm font-medium text-af-ink flex items-center gap-1.5">
                  <template v-if="renamingId === item.id">
                    <input
                      :id="'rename-' + item.id"
                      v-model="renameDraft"
                      type="text"
                      class="bg-af-bg border border-af-accent rounded px-1.5 py-0.5 text-sm text-af-ink w-44 max-w-full focus:outline-none"
                      @keyup.enter="commitRename(item)"
                      @keyup.esc="cancelRename"
                      @blur="commitRename(item)"
                    />
                  </template>
                  <template v-else>
                    <span class="truncate">{{ idx + 1 }}. {{ item.name }}</span>
                    <button
                      class="text-af-muted hover:text-af-accent shrink-0"
                      @click="startRename(item)"
                      title="重命名"
                    >✎</button>
                  </template>
                </div>
                <div class="text-xs text-af-muted mt-0.5">
                  {{ formatTime(item.duration) }} · {{ formatBytes(item.size) }}
                  <span v-if="item.sampleRate"> · {{ item.sampleRate }}Hz</span>
                  <span v-if="item.channels"> · {{ item.channels === 1 ? '单声道' : '立体声' }}</span>
                </div>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <!-- 试听按钮 -->
              <button
                class="btn-secondary btn-sm w-8 h-8 flex items-center justify-center p-0"
                @click="item.isPlaying ? stopPreview(item) : previewAudio(item)"
                :disabled="!item.audioBuffer"
                :title="item.isPlaying ? '停止试听' : '试听裁剪范围'"
              >
                <span v-if="!item.isPlaying">▶</span>
                <span v-else>⏸</span>
              </button>
              <!-- 分割按钮：将音频在分割点处切成两段 -->
              <button
                class="btn-secondary btn-sm"
                :class="item.showSplitUI ? 'bg-af-accent text-white' : ''"
                :disabled="!item.audioBuffer || item.isLoading"
                @click="toggleSplitUI(item)"
                title="框选片段并将其提取到下方"
              >✂ 分割</button>
              <!-- 删除按钮 -->
              <button
                class="btn-secondary btn-sm w-8 h-8 flex items-center justify-center p-0 text-red-400 hover:text-red-300"
                @click="removeAudio(item.id)"
                title="删除"
              >✕</button>
            </div>
          </div>

          <!-- 加载中提示 -->
          <div v-if="item.isLoading" class="text-center py-8 text-af-muted text-sm">
            正在解码音频...
          </div>

          <template v-else>
            <!-- 波形图与裁剪手柄 -->
            <div class="mb-3">
              <div class="text-xs text-af-muted mb-1.5">音频裁剪范围（拖动两端手柄）</div>
              <div class="relative">
                <!-- 波形画布 -->
                <canvas
                  :id="`waveform-${item.id}`"
                  class="w-full h-16 bg-af-bg rounded-md"
                ></canvas>
                <!-- 起始拖动手柄 -->
                <div
                  class="absolute top-0 h-full w-1.5 bg-af-accent rounded cursor-ew-resize shadow-md z-10 hover:bg-af-accent2"
                  :class="item.isDraggingStart ? 'ring-2 ring-white' : ''"
                  :style="{ left: `calc(${item.duration > 0 ? (item.cropStart / item.duration) * 100 : 0}% - 3px)` }"
                  @mousedown="onWaveformMouseDown($event, item, 'start')"
                  title="拖动调整起始时间"
                ></div>
                <!-- 结束拖动手柄 -->
                <div
                  class="absolute top-0 h-full w-1.5 bg-af-accent rounded cursor-ew-resize shadow-md z-10 hover:bg-af-accent2"
                  :class="item.isDraggingEnd ? 'ring-2 ring-white' : ''"
                  :style="{ left: `calc(${item.duration > 0 ? (item.cropEnd / item.duration) * 100 : 100}% - 3px)` }"
                  @mousedown="onWaveformMouseDown($event, item, 'end')"
                  title="拖动调整结束时间"
                ></div>
                <!-- 分割选区黄条（仅分割模式显示）：头 / 尾 -->
                <div
                  v-if="item.showSplitUI"
                  class="absolute top-0 h-full w-1.5 bg-[#f5a623] rounded cursor-ew-resize shadow-md z-20 hover:bg-[#ffb84d]"
                  :class="item.isDraggingSplitStart ? 'ring-2 ring-white' : ''"
                  :style="{ left: `calc(${item.duration > 0 ? (item.splitStart / item.duration) * 100 : 0}% - 3px)` }"
                  @mousedown="onSplitHandleMouseDown($event, item, 'start')"
                  title="拖动调整选区起点（头）"
                ></div>
                <div
                  v-if="item.showSplitUI"
                  class="absolute top-0 h-full w-1.5 bg-[#f5a623] rounded cursor-ew-resize shadow-md z-20 hover:bg-[#ffb84d]"
                  :class="item.isDraggingSplitEnd ? 'ring-2 ring-white' : ''"
                  :style="{ left: `calc(${item.duration > 0 ? (item.splitEnd / item.duration) * 100 : 100}% - 3px)` }"
                  @mousedown="onSplitHandleMouseDown($event, item, 'end')"
                  title="拖动调整选区终点（尾）"
                ></div>
              </div>
              <!-- 试听播放进度条（点击定位，仅在试听时生效）-->
              <div class="mt-2">
                <div class="flex items-center gap-2 text-xs text-af-muted font-mono mb-1">
                  <span>{{ formatTime(item.previewTime) }}</span>
                  <span class="flex-1 text-center">试听进度</span>
                  <span>{{ formatTime(item.duration) }}</span>
                </div>
                <div
                  class="relative h-2.5 bg-af-bg rounded-full cursor-pointer select-none"
                  :class="item.isPlaying ? 'cursor-pointer' : 'cursor-default opacity-60'"
                  @click="seekPreview(item, $event)"
                >
                  <!-- 裁剪区域高亮 -->
                  <div
                    class="absolute top-0 h-full bg-af-accent/20 rounded-full pointer-events-none"
                    :style="{ left: (item.duration > 0 ? (item.cropStart / item.duration) * 100 : 0) + '%', width: (item.duration > 0 ? ((item.cropEnd - item.cropStart) / item.duration) * 100 : 100) + '%' }"
                  ></div>
                  <!-- 已播放进度（高亮）-->
                  <div
                    class="absolute top-0 left-0 h-full bg-af-accent rounded-full pointer-events-none"
                    :style="{ width: (item.duration > 0 ? (item.previewTime / item.duration) * 100 : 0) + '%' }"
                  ></div>
                  <!-- 播放头 -->
                  <div
                    class="absolute top-0 h-full w-0.5 bg-white pointer-events-none"
                    :style="{ left: (item.duration > 0 ? (item.previewTime / item.duration) * 100 : 0) + '%' }"
                  ></div>
                </div>
              </div>
              <!-- 时间输入与片段时长显示 -->
              <div class="flex items-center gap-3 mt-2 text-xs flex-wrap">
                <div class="flex items-center gap-1.5">
                  <label class="text-af-muted">起始</label>
                  <input
                    v-model.number="item.cropStart"
                    type="number"
                    min="0"
                    :max="item.duration"
                    step="0.001"
                    class="form-input w-24 text-xs py-1"
                    @input="redrawWaveform(item)"
                  />
                  <span class="text-af-muted font-mono">{{ formatTime(item.cropStart) }}</span>
                </div>
                <div class="flex items-center gap-1.5">
                  <label class="text-af-muted">结束</label>
                  <input
                    v-model.number="item.cropEnd"
                    type="number"
                    min="0"
                    :max="item.duration"
                    step="0.001"
                    class="form-input w-24 text-xs py-1"
                    @input="redrawWaveform(item)"
                  />
                  <span class="text-af-muted font-mono">{{ formatTime(item.cropEnd) }}</span>
                </div>
                <div class="text-af-muted">
                  片段：<span class="text-af-ink font-mono">{{ formatTime(Math.max(0, item.cropEnd - item.cropStart)) }}</span>
                </div>
              </div>

              <!-- 分割操作面板（仅 showSplitUI 为 true 时显示）：提取选区到下方 -->
              <div v-if="item.showSplitUI" class="mt-2 p-3 rounded-md bg-[#f5a623]/10 border border-[#f5a623]/30">
                <div class="flex items-center gap-3 flex-wrap">
                  <span class="text-xs text-[#f5a623] font-medium">✂ 提取选区</span>
                  <div class="flex items-center gap-1.5">
                    <label class="text-af-muted text-xs">头</label>
                    <input
                      v-model.number="item.splitStart"
                      type="number"
                      min="0"
                      :max="item.splitEnd - 0.05"
                      step="0.001"
                      class="form-input w-24 text-xs py-1"
                      @input="redrawWaveform(item)"
                    />
                  </div>
                  <div class="flex items-center gap-1.5">
                    <label class="text-af-muted text-xs">尾</label>
                    <input
                      v-model.number="item.splitEnd"
                      type="number"
                      :min="item.splitStart + 0.05"
                      :max="item.duration"
                      step="0.001"
                      class="form-input w-24 text-xs py-1"
                      @input="redrawWaveform(item)"
                    />
                  </div>
                  <div class="text-xs text-af-muted">
                    选区：<span class="text-af-ink font-mono">{{ formatTime(Math.max(0, item.splitEnd - item.splitStart)) }}</span>
                  </div>
                  <button
                    class="btn-secondary btn-sm"
                    @click="playSelectionPreview(item)"
                  >{{ isPlayingSelection ? '⏸ 停止' : '▶ 播放选区' }}</button>
                  <div class="flex-1"></div>
                  <button
                    class="btn-primary btn-sm"
                    :disabled="item.splitEnd - item.splitStart < 0.05"
                    @click="splitAudio(item)"
                  >确认分割</button>
                  <button class="btn-secondary btn-sm" @click="item.showSplitUI = false; redrawWaveform(item)">取消</button>
                </div>
                <div class="text-[11px] text-af-muted mt-1.5">
                  提示：拖动波形图上两条黄条（头/尾）框选要提取的片段，点击「确认分割」后，该片段会被复制到原音频下方（原音频保留）。
                </div>
              </div>
            </div>

            <!-- 单音频处理设置 -->
            <div class="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
              <!-- 去杂音开关与强度 -->
              <div class="form-group">
                <label class="form-label flex items-center justify-between">
                  <span>去杂音</span>
                  <input v-model="item.denoise" type="checkbox" class="accent-af-accent" />
                </label>
                <div v-if="item.denoise" class="mt-1">
                  <input
                    v-model.number="item.denoiseIntensity"
                    type="range"
                    min="0"
                    max="100"
                    step="10"
                    class="w-full accent-af-accent h-1"
                  />
                  <div class="text-[11px] text-af-muted mt-0.5">强度：{{ item.denoiseIntensity }}%</div>
                </div>
              </div>

              <!-- 音量模式 -->
              <div class="form-group">
                <label class="form-label">音量模式</label>
                <select v-model="item.volumeMode" class="form-select text-xs py-1">
                  <option value="auto">自动统一音量</option>
                  <option value="manual">手动调整</option>
                </select>
                <div v-if="item.volumeMode === 'manual'" class="mt-1">
                  <input
                    v-model.number="item.volumeManual"
                    type="range"
                    min="0"
                    max="200"
                    step="10"
                    class="w-full accent-af-accent h-1"
                  />
                  <div class="text-[11px] text-af-muted mt-0.5">{{ item.volumeManual }}%</div>
                </div>
              </div>

              <!-- 单音频处理按钮 -->
              <div class="form-group">
                <label class="form-label">操作</label>
                <button
                  class="btn-secondary w-full text-xs py-1.5"
                  :disabled="item.isProcessing"
                  @click="processAudio(item)"
                >
                  <span v-if="item.isProcessing">处理中...</span>
                  <span v-else>处理此音频</span>
                </button>
              </div>
            </div>

            <!-- 处理结果显示 -->
            <div v-if="item.processedUrl" class="mt-3 pt-3 border-t border-af-rule">
              <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
                <div class="text-xs text-af-muted">
                  处理结果：{{ formatBytes(item.processedSize) }} · {{ outputFormat.toUpperCase() }}
                </div>
                <button
                  class="btn-primary btn-sm"
                  @click="downloadOne(item)"
                >
                  下载
                </button>
              </div>
              <!-- 音频预览播放器 -->
              <audio :src="item.processedUrl" controls class="w-full h-8"></audio>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 隐藏的文件输入框（用于「添加音频」按钮）-->
    <input
      ref="fileInput"
      type="file"
      accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac"
      multiple
      class="hidden"
      @change="(e: Event) => handleFilesUpload((e.target as HTMLInputElement).files)"
    />
  </div>
</template>

<style scoped>
/* 页面级局部样式，优先使用 Tailwind */
</style>
