<script setup lang="ts">
// VideoToAudioPage：视频转音频页面
// 从视频文件中提取音频轨道并导出为音频文件
// 功能：
//   1. 视频预览（含音量、播放控制）
//   2. 时间范围裁剪（拖动选择片段）
//   3. 音量统一设置（0-200%，提取时应用增益）
//   4. 多格式导出：WAV（无损 PCM）、OGG（Vorbis）、WebM（Opus）、MP3（lame.js，CDN 按需加载）
// 实现方式：
//   - <video> 加载视频源（可见预览 + 提供音频流）
//   - AudioContext 接管音频，通过 GainNode 应用音量后录制
//   - MediaRecorder 录制为 webm/ogg
//   - WAV 用 AudioBuffer 编码为 16-bit PCM
//   - MP3 通过 CDN 动态加载 lamejs@1.2.1 编码
import { ref, reactive, computed, inject, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { saveAs } from 'file-saver'
import JSZip from 'jszip'                       // 批量导出 ZIP 打包
import UploadZone from '../../components/UploadZone.vue'
import HelpBtn from '../../components/HelpBtn.vue'
import { pushPendingAudio } from '../../../stores/audioBridge'

const t = inject<(key: string) => string>('t', (key) => key)
const emit = defineEmits<{
  (e: 'status', msg: string): void
  (e: 'toast', text: string, type?: 'info' | 'success' | 'warning' | 'error'): void
  (e: 'loading', open: boolean, text?: string): void
  (e: 'go-audio-process'): void
}>()

function setStatus(msg: string) { emit('status', msg) }
function toast(text: string, type: 'info' | 'success' | 'warning' | 'error' = 'info') { emit('toast', text, type) }
function loading(open: boolean, text?: string) { emit('loading', open, text) }

// ============ 状态 ============
const videoFile = ref<File | null>(null)        // 用户选择的视频文件
const videoUrl = ref('')                          // 视频 ObjectURL
const videoDuration = ref(0)                       // 视频总时长（秒）
const videoWidth = ref(0)                          // 视频宽度
const videoHeight = ref(0)                         // 视频高度
const hasAudioTrack = ref(false)                   // 视频是否包含音频轨道
const errorMessage = ref('')                       // 错误提示

// 视频预览播放控制
const isPlaying = ref(false)
const currentTime = ref(0)
const previewVolume = ref(100)                     // 预览音量（0-100，影响 video.volume）
// 试听防抖标志：避免快速连点造成竞态（播放/暂停状态错乱）
let isPreviewing = false

// 时间范围裁剪（单位：秒）
const rangeStart = ref(0)
const rangeEnd = ref(0)
const isDraggingRangeStart = ref(false)
const isDraggingRangeEnd = ref(false)

// 提取音量增益（0-200，100 = 原音量，>100 放大，<100 衰减）
const extractVolume = ref(100)

// 导出格式：wav / ogg / webm / mp3
const exportFormat = ref<'wav' | 'ogg' | 'webm' | 'mp3'>('wav')
const exportName = ref('audio_export')

// 提取状态
const isExtracting = ref(false)
const extractProgress = ref(0)                     // 0-100

// 提取结果
const audioUrl = ref('')                           // 提取出的音频 URL
const audioBlob = ref<Blob | null>(null)           // 提取出的音频 Blob
const audioSize = ref(0)                           // 音频文件大小（字节）
const audioDuration = ref(0)                        // 提取出的音频时长（秒）

// 隐藏的视频元素引用（用于加载视频、提取音频）
const hiddenVideo = ref<HTMLVideoElement | null>(null)
// 可见的视频预览元素
const previewVideo = ref<HTMLVideoElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

// 音频可视化
const resultAudioEl = ref<HTMLAudioElement | null>(null)
const vizCanvas = ref<HTMLCanvasElement | null>(null)
let vizCtx: AudioContext | null = null
let vizAnalyser: AnalyserNode | null = null
let vizSource: MediaElementAudioSourceNode | null = null
let vizRaf = 0
const vizPlaying = ref(false)

// 音频提取用的 AudioContext（每次提取时新建，结束后关闭）
let extractAudioCtx: AudioContext | null = null

// 关键缓存：MediaElementSourceNode 与 video 元素是 1:1 绑定关系
// 同一 video 元素只能创建一次 sourceNode，否则会抛出
// "HTMLMediaElement already connected previously to a different MediaElementSourceNode" 错误
// 所以在组件级缓存 sourceNode 和所属的 AudioContext，每次提取时复用
// 关键修复：之前每次 extractAudio 都 createMediaElementSource，第二次提取就报错
let mediaElementSource: MediaElementAudioSourceNode | null = null
let mediaElementCtx: AudioContext | null = null

/**
 * 获取（或创建）video 元素的 MediaElementSourceNode
 * 关键设计：
 *   1. sourceNode 与 video 元素绑定（不是 src），整个组件生命周期内复用
 *   2. sourceNode 与创建时的 AudioContext 绑定，不能跨 ctx 使用
 *   3. 因此 ctx 也需缓存复用，仅在组件卸载时关闭
 *   4. 切换视频文件（src 变化）不影响 sourceNode 有效性
 * @param v HTMLVideoElement
 * @returns sourceNode + 所属 AudioContext
 */
function getOrCreateMediaElementSource(v: HTMLVideoElement): {
  source: MediaElementAudioSourceNode
  ctx: AudioContext
} {
  if (mediaElementSource && mediaElementCtx && mediaElementCtx.state !== 'closed') {
    return { source: mediaElementSource, ctx: mediaElementCtx }
  }
  // 旧 ctx 已关闭，重新创建（理论上不会发生，除非组件异常）
  mediaElementCtx = new AudioContext()
  mediaElementSource = mediaElementCtx.createMediaElementSource(v)
  return { source: mediaElementSource, ctx: mediaElementCtx }
}

// ============ 格式化 ============
function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + ' KB'
  return (bytes / 1024 / 1024).toFixed(2) + ' MB'
}

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '00:00.000'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  const ms = Math.floor((seconds - Math.floor(seconds)) * 1000)
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`
}

const formattedDuration = computed(() => formatTime(videoDuration.value))
const formattedCurrentTime = computed(() => formatTime(currentTime.value))
const extractDuration = computed(() => Math.max(0, rangeEnd.value - rangeStart.value))
const formattedExtractDuration = computed(() => formatTime(extractDuration.value))

// 裁剪区域在进度条上的位置（百分比）
const rangeStartPercent = computed(() => videoDuration.value > 0 ? (rangeStart.value / videoDuration.value) * 100 : 0)
const rangeEndPercent = computed(() => videoDuration.value > 0 ? (rangeEnd.value / videoDuration.value) * 100 : 100)
const currentTimePercent = computed(() => videoDuration.value > 0 ? (currentTime.value / videoDuration.value) * 100 : 0)

// ============ 文件上传 ============
async function handleFileUpload(files: FileList | null) {
  if (!files || !files.length) return
  const f = files[0]
  if (!f.type.startsWith('video/')) {
    toast('请选择视频文件', 'warning')
    return
  }
  resetState()
  videoFile.value = f
  videoUrl.value = URL.createObjectURL(f)
  setStatus(`已加载视频：${f.name}`)
  await nextTick()
  const v = hiddenVideo.value
  if (v) v.load()
  const pv = previewVideo.value
  if (pv) pv.load()
}

function reupload() {
  if (fileInput.value) {
    fileInput.value.value = ''
    fileInput.value.click()
  }
}

// 视频元数据加载完成
function onVideoLoadedMetadata() {
  const v = hiddenVideo.value || previewVideo.value
  if (!v) return
  videoDuration.value = v.duration
  videoWidth.value = v.videoWidth
  videoHeight.value = v.videoHeight
  rangeStart.value = 0
  rangeEnd.value = v.duration
  detectAudioTrack(v)
  setStatus(`视频已就绪：${videoWidth.value}×${videoHeight.value}，时长 ${formattedDuration.value}`)
}

function onVideoError() {
  const v = hiddenVideo.value || previewVideo.value
  if (!v) return
  const code = v.error?.code
  const messages: Record<number, string> = {
    1: '视频加载被中止',
    2: '网络错误导致视频加载失败',
    3: '视频解码失败，当前浏览器不支持该编码格式',
    4: '视频格式不受支持',
  }
  errorMessage.value = messages[code || 0] || '视频加载失败'
  toast(errorMessage.value, 'error')
}

// 检测视频是否包含音频轨道
function detectAudioTrack(v: HTMLVideoElement) {
  try {
    const anyV = v as any
    if (anyV.audioTracks) {
      hasAudioTrack.value = anyV.audioTracks.length > 0
      return
    }
    if ('captureStream' in v) {
      const stream = (v as any).captureStream()
      hasAudioTrack.value = stream.getAudioTracks().length > 0
      stream.getTracks().forEach((t: MediaStreamTrack) => t.stop())
      return
    }
    hasAudioTrack.value = true
  } catch {
    hasAudioTrack.value = true
  }
}

// ============ 视频预览播放控制 ============
function togglePlay() {
  const v = previewVideo.value
  if (!v) return
  if (v.paused) {
    v.play()
  } else {
    v.pause()
  }
}

function onPlay() { isPlaying.value = true }
function onPause() { isPlaying.value = false }

// 预览音量变化时同步到 video 元素
watch(previewVolume, (val) => {
  if (previewVideo.value) previewVideo.value.volume = val / 100
})

// 视频时间更新
function onTimeUpdate() {
  const v = previewVideo.value
  if (!v) return
  currentTime.value = v.currentTime
  // 播放到末尾时自动暂停并回到起点（单次试听，不循环）
  if (v.currentTime >= rangeEnd.value) {
    v.pause()
    v.currentTime = rangeStart.value
    isPlaying.value = false
  }
  // 早于起点时跳到起点
  if (v.currentTime < rangeStart.value) {
    v.currentTime = rangeStart.value
  }
}

// 点击进度条跳转
function onProgressClick(e: MouseEvent) {
  const v = previewVideo.value
  if (!v || videoDuration.value <= 0) return
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const percent = (e.clientX - rect.left) / rect.width
  v.currentTime = Math.max(rangeStart.value, Math.min(rangeEnd.value, percent * videoDuration.value))
}

// ============ 时间范围裁剪（拖动）============
// 关键 bug 修复：之前用 (e.currentTarget as HTMLElement).parentElement 获取进度条容器，
// 但 mousemove 事件回调中 e.currentTarget 已为 null（事件已结束）
// 改为：mousedown 时直接捕获进度条容器的 rect，避免后续依赖 e.currentTarget
function onRangeStartMouseDown(e: MouseEvent) {
  e.stopPropagation()
  e.preventDefault()
  isDraggingRangeStart.value = true
  // 在 mousedown 时立即捕获进度条容器的 rect（此时事件尚未结束，currentTarget 有效）
  const track = (e.currentTarget as HTMLElement).parentElement as HTMLElement
  if (!track) return
  const rect = track.getBoundingClientRect()
  const onMove = (ev: MouseEvent) => {
    const v = previewVideo.value
    if (!v || videoDuration.value <= 0) return
    // 用闭包捕获的 rect 计算位置（不依赖 ev.currentTarget）
    const percent = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
    rangeStart.value = Math.max(0, Math.min(rangeEnd.value - 0.1, percent * videoDuration.value))
  }
  const onUp = () => {
    isDraggingRangeStart.value = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

function onRangeEndMouseDown(e: MouseEvent) {
  e.stopPropagation()
  e.preventDefault()
  isDraggingRangeEnd.value = true
  // 在 mousedown 时立即捕获进度条容器的 rect
  const track = (e.currentTarget as HTMLElement).parentElement as HTMLElement
  if (!track) return
  const rect = track.getBoundingClientRect()
  const onMove = (ev: MouseEvent) => {
    const v = previewVideo.value
    if (!v || videoDuration.value <= 0) return
    const percent = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width))
    rangeEnd.value = Math.min(videoDuration.value, Math.max(rangeStart.value + 0.1, percent * videoDuration.value))
  }
  const onUp = () => {
    isDraggingRangeEnd.value = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

// 预览所选片段
// 彻底修复多次点击/延迟播放问题：
//   1. 删除 loopPlayback（循环模式导致按钮变成播放/暂停切换，每次停止都要单独点一次）
//   2. 删除"播放中点击=暂停"逻辑，改为"无论状态都跳到 rangeStart 重新试听"（符合用户直觉）
//   3. 增加 isPreviewing 防抖，避免快速连点造成竞态
//   4. 仅当 currentTime 确实需要 seek 时才等待 seeked 事件（避免当前位置已在起点时等满超时）
//   5. 超时从 1000ms 缩短到 200ms（即使最坏路径延迟也可控）
async function previewSelectedRange() {
  const v = previewVideo.value
  if (!v || isPreviewing) return
  isPreviewing = true
  try {
    // 无论当前是否在播放，都先暂停再跳到起点重新播放
    v.pause()
    v.currentTime = rangeStart.value
    // 仅当当前位置与目标位置差距 > 0.05 秒时才等待 seeked（避免无 seek 时等满超时）
    const needsSeek = Math.abs(v.currentTime - rangeStart.value) > 0.05
    if (needsSeek) {
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => { if (done) return; done = true; cleanup(); resolve() }
        const cleanup = () => {
          v.removeEventListener('seeked', finish)
          clearTimeout(timer)
        }
        v.addEventListener('seeked', finish, { once: true })
        const timer = setTimeout(finish, 200)  // 超时从 1000ms 缩短到 200ms
      })
    }
    v.volume = previewVolume.value / 100
    await v.play()
    isPlaying.value = true
  } catch {
    // 若 play 被浏览器拒绝（如未交互），提示用户
    toast('播放被浏览器拒绝，请重新点击', 'warning')
    isPlaying.value = false
  } finally {
    isPreviewing = false
  }
}

// ============ MP3 编码（动态加载 lamejs）============
let lamejsLoaded: boolean | null = null

// 动态加载 lamejs 库（CDN）
async function loadLamejs(): Promise<boolean> {
  if (lamejsLoaded === true) return true
  if (lamejsLoaded === false) return false
  try {
    // 等待 lamejs 全局变量可用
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
// 关键修复：之前只把左声道传给 encodeBuffer，立体声（numberOfChannels=2）时
// lamejs 内部会访问右声道 right[0]，right 为 undefined → 报
// "Cannot read properties of undefined (reading '0')"
// 现在按声道数正确取每声道数据并传参；>2 声道降级为立体声（lamejs 仅支持 1/2 声道）
function encodeAudioBufferToMp3(buffer: AudioBuffer, kbps = 128): Blob {
  const lamejs = (window as any).lamejs
  if (!lamejs || !lamejs.Mp3Encoder) {
    throw new Error('MP3 编码库未正确加载')
  }
  // lamejs Mp3Encoder 仅支持 1 或 2 声道；多声道降级为立体声（取前 2 声道）
  const srcChannels = buffer.numberOfChannels
  const encChannels = srcChannels >= 2 ? 2 : 1
  const mp3encoder = new lamejs.Mp3Encoder(encChannels, buffer.sampleRate, kbps)

  // 准备需要编码的声道数据（Float32 → Int16）
  const int16Channels: Int16Array[] = []
  for (let c = 0; c < encChannels; c++) {
    const samples = buffer.getChannelData(c)
    const int16 = new Int16Array(samples.length)
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]))
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
    }
    int16Channels.push(int16)
  }

  const blockSize = 1152
  const mp3Data: Uint8Array[] = []
  const totalSamples = int16Channels[0].length
  for (let i = 0; i < totalSamples; i += blockSize) {
    const chunks = int16Channels.map((ch) => ch.subarray(i, i + blockSize))
    // 单声道只传左声道；立体声必须同时传右声道，否则 lamejs 访问 undefined[0]
    const mp3buf = encChannels === 1
      ? mp3encoder.encodeBuffer(chunks[0])
      : mp3encoder.encodeBuffer(chunks[0], chunks[1])
    if (mp3buf && mp3buf.length > 0) mp3Data.push(new Uint8Array(mp3buf))
  }
  const end = mp3encoder.flush()
  if (end && end.length > 0) mp3Data.push(new Uint8Array(end))
  // 合并
  const total = mp3Data.reduce((s, a) => s + a.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of mp3Data) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return new Blob([result], { type: 'audio/mp3' })
}

// ============ 音频提取核心 ============
// 完整流程：
//   1. seek 到 rangeStart
//   2. AudioContext + GainNode 应用音量
//   3. MediaRecorder 录制到 rangeEnd
//   4. 按格式编码
async function extractAudio() {
  const v = hiddenVideo.value
  if (!v || !videoFile.value) {
    toast('请先上传视频', 'warning')
    return
  }
  if (!hasAudioTrack.value) {
    toast('视频不包含音频轨道', 'warning')
    return
  }
  if (rangeEnd.value <= rangeStart.value) {
    toast('结束时间必须大于开始时间', 'warning')
    return
  }
  // MP3 格式需要预加载 lamejs
  if (exportFormat.value === 'mp3') {
    loading(true, '正在加载 MP3 编码库...')
    const ok = await loadLamejs()
    loading(false)
    if (!ok) {
      toast('MP3 编码库加载失败，已切换为 WAV 格式', 'warning')
      exportFormat.value = 'wav'
    }
  }

  isExtracting.value = true
  extractProgress.value = 0
  loading(true, '正在提取音频...')
  setStatus('开始提取音频...')

  // 清理旧结果
  if (audioUrl.value) URL.revokeObjectURL(audioUrl.value)
  audioUrl.value = ''
  audioBlob.value = null
  audioSize.value = 0
  audioDuration.value = 0

  let mediaRecorder: MediaRecorder | null = null
  let audioChunks: Blob[] = []
  let stream: MediaStream | null = null
  // 临时节点：每次提取时新建，cleanup 时 disconnect（不删除缓存的 sourceNode）
  let gainNode: GainNode | null = null
  let destNode: MediaStreamAudioDestinationNode | null = null

  const cleanup = () => {
    // 关键：仅 disconnect 临时节点，不关闭 mediaElementCtx（保留供下次复用）
    // sourceNode 是缓存的，不在此处 disconnect（避免下次复用时状态异常）
    try { if (gainNode) gainNode.disconnect() } catch {}
    try { if (destNode) destNode.disconnect() } catch {}
    if (stream) stream.getTracks().forEach(t => t.stop())
    v.pause()
    v.currentTime = rangeStart.value
    extractAudioCtx = null
  }

  try {
    v.currentTime = rangeStart.value
    v.muted = false
    v.volume = 1

    await new Promise<void>((resolve) => {
      const onSeeked = () => { v.removeEventListener('seeked', onSeeked); resolve() }
      v.addEventListener('seeked', onSeeked)
    })

    // 获取（或复用）video 元素的 MediaElementSourceNode
    // 关键修复：之前每次 new AudioContext + createMediaElementSource，第二次提取就报错
    //   "HTMLMediaElement already connected previously to a different MediaElementSourceNode"
    //   现在改为组件级缓存 sourceNode + ctx，复用同一 ctx
    const { source: sourceNode, ctx: audioCtx } = getOrCreateMediaElementSource(v)
    // 恢复 ctx 状态（被 suspended 时恢复，确保音频流可处理）
    if (audioCtx.state === 'suspended') {
      try { await audioCtx.resume() } catch {}
    }
    extractAudioCtx = audioCtx  // 仅用于状态记录，不在此处关闭
    // 每次提取新建 gainNode 和 destNode（这两个是临时节点，可自由 disconnect）
    gainNode = audioCtx.createGain()
    // 音量增益：100 = 1.0，200 = 2.0，50 = 0.5
    gainNode.gain.value = extractVolume.value / 100
    destNode = audioCtx.createMediaStreamDestination()
    // 关键：先 disconnect sourceNode 的旧连接（避免上次的 gainNode 残留）
    try { sourceNode.disconnect() } catch {}
    sourceNode.connect(gainNode)
    gainNode.connect(destNode)
    // 不连接到 audioCtx.destination，避免预览时听到（用户已通过 previewVideo 听过）
    stream = destNode.stream

    // 选择 MediaRecorder 的 mimeType
    let mimeType = ''
    if (exportFormat.value === 'ogg') {
      mimeType = 'audio/ogg;codecs=vorbis'
      if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/ogg'
    } else if (exportFormat.value === 'webm') {
      mimeType = 'audio/webm;codecs=opus'
      if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/webm'
    } else {
      // wav 和 mp3 都先录制为 webm 再转码
      mimeType = 'audio/webm;codecs=opus'
      if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/webm'
    }
    if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = ''

    mediaRecorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream)
    audioChunks = []

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data)
    }

    const recorderStopped = new Promise<Blob>((resolve) => {
      mediaRecorder!.onstop = () => {
        const type = mimeType || 'audio/webm'
        resolve(new Blob(audioChunks, { type }))
      }
    })

    // 进度更新
    const totalDuration = (rangeEnd.value - rangeStart.value) * 1000
    const startTime = performance.now()
    const progressTimer = setInterval(() => {
      const elapsed = performance.now() - startTime
      extractProgress.value = Math.min(99, Math.round((elapsed / totalDuration) * 100))
    }, 100)

    const onTimeUpdate = () => {
      if (v.currentTime >= rangeEnd.value) {
        v.pause()
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
          mediaRecorder.stop()
        }
      }
    }
    v.addEventListener('timeupdate', onTimeUpdate)

    mediaRecorder.start(100)
    await v.play()

    const webmBlob = await recorderStopped
    clearInterval(progressTimer)
    v.removeEventListener('timeupdate', onTimeUpdate)
    extractProgress.value = 100

    // 防御性检查：录制的 blob 不能为空
    if (!webmBlob || webmBlob.size === 0) {
      throw new Error('录制的音频为空，请检查视频是否包含音频轨道或裁剪范围是否有效')
    }

    // 按格式编码
    let finalBlob: Blob
    if (exportFormat.value === 'wav') {
      setStatus('正在转换为 WAV 格式...')
      finalBlob = await convertWebmToWav(webmBlob, extractAudioCtx)
    } else if (exportFormat.value === 'mp3') {
      setStatus('正在转换为 MP3 格式...')
      finalBlob = await convertWebmToMp3(webmBlob, extractAudioCtx)
    } else {
      // ogg / webm 直接使用录制的 blob
      finalBlob = webmBlob
    }

    audioBlob.value = finalBlob
    audioSize.value = finalBlob.size
    audioUrl.value = URL.createObjectURL(finalBlob)
    // 估算音频时长（用提取时长）
    audioDuration.value = extractDuration.value

    toast(`音频提取完成：${formatBytes(finalBlob.size)}`, 'success')
    setStatus('音频提取完成')
  } catch (e) {
    toast('音频提取失败：' + (e as Error).message, 'error')
    setStatus('音频提取失败')
  } finally {
    cleanup()
    isExtracting.value = false
    loading(false)
  }
}

// 将 webm Blob 转换为 WAV Blob
// 关键修复：之前若 decodeAudioData 返回 undefined（部分浏览器对空/损坏数据的行为），
// 后续 buffer.getChannelData(0) 会抛 "Cannot read properties of undefined (reading '0')"
// 现在加防御性检查，提前抛出可读错误
async function convertWebmToWav(webmBlob: Blob, audioCtx: AudioContext): Promise<Blob> {
  const arrayBuffer = await webmBlob.arrayBuffer()
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new Error('音频数据为空，无法转换')
  }
  const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
  if (!audioBuffer || audioBuffer.numberOfChannels === 0 || audioBuffer.length === 0) {
    throw new Error('音频解码失败：无效的音频数据')
  }
  return encodeAudioBufferToWav(audioBuffer)
}

// 将 webm Blob 转换为 MP3 Blob
async function convertWebmToMp3(webmBlob: Blob, audioCtx: AudioContext): Promise<Blob> {
  const arrayBuffer = await webmBlob.arrayBuffer()
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new Error('音频数据为空，无法转换')
  }
  const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
  if (!audioBuffer || audioBuffer.numberOfChannels === 0 || audioBuffer.length === 0) {
    throw new Error('音频解码失败：无效的音频数据')
  }
  return encodeAudioBufferToMp3(audioBuffer)
}

// 将 AudioBuffer 编码为 16-bit PCM WAV
function encodeAudioBufferToWav(buffer: AudioBuffer): Blob {
  const numChannels = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const numFrames = buffer.length
  const bitsPerSample = 16
  const bytesPerSample = bitsPerSample / 8
  const blockAlign = numChannels * bytesPerSample
  const dataSize = numFrames * blockAlign
  const bufferSize = 44 + dataSize

  const arrayBuffer = new ArrayBuffer(bufferSize)
  const view = new DataView(arrayBuffer)

  writeString(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(view, 8, 'WAVE')
  writeString(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeString(view, 36, 'data')
  view.setUint32(40, dataSize, true)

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

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}

// ============ 下载 ============
function downloadAudio() {
  if (!audioBlob.value) {
    toast('请先提取音频', 'warning')
    return
  }
  const ext = exportFormat.value
  saveAs(audioBlob.value, `${exportName.value}.${ext}`)
  toast(`已下载：${exportName.value}.${ext}`, 'success')
}

// ============ 音频可视化（频谱）============
function initVizAudioContext(audio: HTMLAudioElement) {
  if (vizCtx && vizCtx.state !== 'closed') return
  vizCtx = new AudioContext()
  vizAnalyser = vizCtx.createAnalyser()
  vizAnalyser.fftSize = 256
  vizAnalyser.smoothingTimeConstant = 0.75
  vizSource = vizCtx.createMediaElementSource(audio)
  vizSource.connect(vizAnalyser)
  vizAnalyser.connect(vizCtx.destination)
}

function startVisualization() {
  if (!vizAnalyser || !vizCanvas.value) return
  vizPlaying.value = true
  const c = vizCanvas.value
  const ctx = c.getContext('2d')!
  const bufferLen = vizAnalyser.frequencyBinCount
  const dataArray = new Uint8Array(bufferLen)
  const dpr = window.devicePixelRatio || 1
  const rect = c.parentElement!.getBoundingClientRect()
  c.width = rect.width * dpr; c.height = 120 * dpr
  c.style.width = rect.width + 'px'; c.style.height = '120px'
  ctx.scale(dpr, dpr)

  const draw = () => {
    vizRaf = requestAnimationFrame(draw)
    vizAnalyser!.getByteFrequencyData(dataArray)
    const w = c.width / dpr, h = c.height / dpr
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = 'rgba(14, 14, 20, 0.6)'
    ctx.fillRect(0, 0, w, h)
    const barW = (w / bufferLen) * 2.5
    const gap = (w / bufferLen) * 0.5
    for (let i = 0; i < bufferLen; i++) {
      const value = dataArray[i] / 255
      const barH = Math.pow(value, 0.7) * (h - 4)
      const x = i * (barW + gap), y = h - barH - 2
      const hue = 180 + (i / bufferLen) * 100
      ctx.fillStyle = `hsla(${hue}, 80%, 55%, 0.85)`
      const r = Math.min(barW / 2, 3)
      ctx.beginPath()
      ctx.moveTo(x + r, y); ctx.lineTo(x + barW - r, y); ctx.quadraticCurveTo(x + barW, y, x + barW, y + r)
      ctx.lineTo(x + barW, h - 2); ctx.lineTo(x, h - 2); ctx.lineTo(x, y + r)
      ctx.quadraticCurveTo(x, y, x + r, y); ctx.fill()
    }
  }
  draw()
}

function stopVisualization() {
  vizPlaying.value = false
  if (vizRaf) { cancelAnimationFrame(vizRaf); vizRaf = 0 }
}

function onAudioPlay() {
  initVizAudioContext(resultAudioEl.value!)
  if (vizCtx && vizCtx.state === 'suspended') vizCtx.resume()
  startVisualization()
}
function onAudioPause() { stopVisualization() }
function onAudioEnded() { stopVisualization(); vizPlaying.value = false }

function cleanupVisualization() {
  stopVisualization()
  try { vizSource?.disconnect() } catch {}
  try { vizAnalyser?.disconnect() } catch {}
  try { vizCtx?.close() } catch {}
  vizCtx = null; vizAnalyser = null; vizSource = null
}

// ============ 批量模式 ============
// 批量模式：多视频文件导入，串行提取每个视频的完整音频，支持 ZIP 打包下载
// 与单文件模式独立，不使用裁剪范围（提取整个时长），复用 extractVolume/exportFormat 设置

// 模式切换：单文件 / 批量
// 默认批量模式，让用户一进来就能看到多文件上传
type WorkMode = 'single' | 'batch'
const workMode = ref<WorkMode>('batch')

// 批量任务项数据结构
interface BatchItem {
  id: string                       // 唯一标识
  file: File                       // 原始视频文件
  name: string                     // 文件名（不含扩展名）
  status: 'pending' | 'processing' | 'done' | 'failed'  // 处理状态
  errorMsg?: string                // 失败原因
  resultBlob?: Blob                // 提取结果
  resultUrl?: string               // 结果 ObjectURL（用于试听）
  resultSize: number               // 结果大小（字节）
  duration: number                 // 视频时长（秒）
  waveformData?: number[]          // 波形数据（200 个采样点峰值，用于绘制波形图）
}

// 批量任务列表
const batchList = ref<BatchItem[]>([])
// 批量处理进度（0-100）
const batchProgress = ref(0)
// 是否正在批量处理
const isBatchProcessing = ref(false)
// 批量文件输入框引用
const batchFileInput = ref<HTMLInputElement | null>(null)

// 行内重命名：同一时刻仅一个批量项处于编辑态
const renameId = ref<string | null>(null)
const renameDraft = ref('')
function startRename(item: BatchItem) {
  renameDraft.value = item.name
  renameId.value = item.id
  nextTick(() => {
    const el = document.getElementById('v-rename-' + item.id) as HTMLInputElement | null
    if (el) { el.focus(); el.select() }
  })
}
function commitRename(item: BatchItem) {
  const v = renameDraft.value.trim()
  if (v) item.name = v
  renameId.value = null
}
function cancelRename() {
  renameId.value = null
}

// 生成唯一 ID
function genBatchId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2, 5)
}

// 批量上传：接收多个视频文件，加入任务列表
function handleBatchUpload(files: FileList | null) {
  if (!files || !files.length) return
  let added = 0
  for (const f of Array.from(files)) {
    if (!f.type.startsWith('video/')) {
      toast(`跳过非视频文件：${f.name}`, 'warning')
      continue
    }
    const item: BatchItem = {
      id: genBatchId(),
      file: f,
      name: f.name.replace(/\.[^.]+$/, ''),
      status: 'pending',
      resultSize: 0,
      duration: 0,
    }
    batchList.value.push(item)
    added++
  }
  if (added > 0) {
    setStatus(`已添加 ${added} 个视频到批量列表`)
    toast(`已添加 ${added} 个视频`, 'success')
  }
}

// 重新上传（批量模式）：打开文件选择器追加文件
function batchReupload() {
  if (batchFileInput.value) {
    batchFileInput.value.value = ''
    batchFileInput.value.click()
  }
}

// 移除单个批量任务
function removeBatchItem(id: string) {
  const idx = batchList.value.findIndex(it => it.id === id)
  if (idx >= 0) {
    const item = batchList.value[idx]
    if (item.resultUrl) URL.revokeObjectURL(item.resultUrl)
    batchList.value.splice(idx, 1)
  }
}

// 清空批量列表
function clearBatchList() {
  batchList.value.forEach(it => {
    if (it.resultUrl) URL.revokeObjectURL(it.resultUrl)
  })
  batchList.value = []
  setStatus('已清空批量列表')
}

// 下载单个批量任务的结果
function downloadBatchItem(item: BatchItem) {
  if (!item.resultBlob) {
    toast('该任务无提取结果', 'warning')
    return
  }
  saveAs(item.resultBlob, `${item.name}.${exportFormat.value}`)
  toast(`已下载：${item.name}.${exportFormat.value}`, 'success')
}

// 将提取的音频快速转入「音频处理」页面进行裁剪/降噪/音量统一
function sendToAudioProcess(item: BatchItem) {
  if (!item.resultBlob) {
    toast('该音频尚未提取完成', 'warning')
    return
  }
  // 依据导出格式确定扩展名（blob.type 可能为空，回退到 exportFormat）
  let ext = exportFormat.value
  const bt = (item.resultBlob.type || '').toLowerCase()
  if (bt.includes('wav')) ext = 'wav'
  else if (bt.includes('mpeg') || bt.includes('mp3')) ext = 'mp3'
  else if (bt.includes('ogg')) ext = 'ogg'
  else if (bt.includes('webm')) ext = 'webm'
  const name = `${item.name}.${ext}`
  const file = new File([item.resultBlob], name, { type: item.resultBlob.type || 'audio/wav' })
  pushPendingAudio(file)
  emit('go-audio-process')
  toast(`已转入音频处理：${name}`, 'success')
}

// 一键将所有已提取完成的音频转入「音频处理」页面
function sendAllToAudioProcess() {
  const doneItems = batchList.value.filter(it => it.status === 'done' && it.resultBlob)
  if (doneItems.length === 0) {
    toast('没有已提取完成的音频可转入', 'warning')
    return
  }
  let okCount = 0
  for (const it of doneItems) {
    let ext = exportFormat.value
    const bt = (it.resultBlob!.type || '').toLowerCase()
    if (bt.includes('wav')) ext = 'wav'
    else if (bt.includes('mpeg') || bt.includes('mp3')) ext = 'mp3'
    else if (bt.includes('ogg')) ext = 'ogg'
    else if (bt.includes('webm')) ext = 'webm'
    const name = `${it.name}.${ext}`
    const file = new File([it.resultBlob!], name, { type: it.resultBlob!.type || 'audio/wav' })
    pushPendingAudio(file)
    okCount++
  }
  emit('go-audio-process')
  toast(`已将 ${okCount} 条音频转入音频处理`, 'success')
}

// 批量打包下载所有已完成的结果（ZIP）
async function downloadBatchAll() {
  const doneItems = batchList.value.filter(it => it.status === 'done' && it.resultBlob)
  if (doneItems.length === 0) {
    toast('没有可下载的提取结果', 'warning')
    return
  }
  // 若只有一个文件，直接下载
  if (doneItems.length === 1) {
    downloadBatchItem(doneItems[0])
    return
  }
  loading(true, '正在打包 ZIP...')
  try {
    const zip = new JSZip()
    // 用于处理重名文件
    const usedNames = new Set<string>()
    for (const it of doneItems) {
      let fileName = `${it.name}.${exportFormat.value}`
      // 重名时追加序号
      if (usedNames.has(fileName)) {
        let i = 1
        while (usedNames.has(`${it.name}_${i}.${exportFormat.value}`)) i++
        fileName = `${it.name}_${i}.${exportFormat.value}`
      }
      usedNames.add(fileName)
      zip.file(fileName, it.resultBlob!)
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    saveAs(blob, `audio_batch_${Date.now()}.zip`)
    toast(`已打包下载 ${doneItems.length} 个音频文件`, 'success')
    setStatus(`已下载 ${doneItems.length} 个音频文件`)
  } catch (e) {
    toast('打包下载失败：' + (e as Error).message, 'error')
  } finally {
    loading(false)
  }
}

// ============ 批量模式音频波形可视化 ============
// 为每个批量任务项生成静态波形图，直观显示音频音量分布

// 批量波形 canvas 引用：key = item.id, value = HTMLCanvasElement
const batchWaveformRefs = reactive<Record<string, HTMLCanvasElement | null>>({})

// 从 AudioBuffer 生成波形数据（200 个采样点的峰值）
// 用于在批量列表中绘制静态波形图，试听前即可直观看到音频音量分布
function generateWaveformFromBuffer(buffer: AudioBuffer): number[] {
  const channelData = buffer.getChannelData(0)
  const samples = 200  // 采样点数量
  const step = Math.max(1, Math.floor(channelData.length / samples))
  const waveform: number[] = []
  for (let i = 0; i < samples; i++) {
    const start = i * step
    const end = Math.min(start + step, channelData.length)
    // 取该区间的最大绝对值作为峰值
    let peak = 0
    for (let j = start; j < end; j++) {
      const v = Math.abs(channelData[j])
      if (v > peak) peak = v
    }
    waveform.push(peak)
  }
  return waveform
}

// 绘制单个批量任务项的波形图
// 采用垂直对称的柱状波形（类似 Audition/Audacity 的波形显示）
function drawBatchWaveform(canvas: HTMLCanvasElement, data: number[]) {
  if (!data || data.length === 0) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const rect = canvas.getBoundingClientRect()
  if (rect.width === 0) return
  // 设置 canvas 实际像素尺寸（适配高分屏）
  canvas.width = rect.width * dpr
  canvas.height = 40 * dpr
  canvas.style.height = '40px'
  ctx.scale(dpr, dpr)
  const w = rect.width
  const h = 40
  // 清空画布并绘制背景
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = 'rgba(14, 14, 20, 0.4)'
  ctx.fillRect(0, 0, w, h)
  // 计算柱宽和间距
  const barCount = data.length
  const barW = Math.max(1, w / barCount - 1)
  const gap = barCount > 1 ? (w - barW * barCount) / (barCount - 1) : 0
  const midY = h / 2
  // 绘制波形柱（垂直对称）
  for (let i = 0; i < barCount; i++) {
    const v = data[i]
    const barH = Math.max(1, v * (h - 4))
    const x = i * (barW + gap)
    const y = midY - barH / 2
    ctx.fillStyle = '#00d4aa'
    ctx.fillRect(x, y, barW, barH)
  }
  // 绘制中线
  ctx.strokeStyle = 'rgba(0, 212, 170, 0.3)'
  ctx.lineWidth = 0.5
  ctx.beginPath()
  ctx.moveTo(0, midY)
  ctx.lineTo(w, midY)
  ctx.stroke()
}

// 重绘所有已完成任务项的波形图
function redrawAllBatchWaveforms() {
  for (const item of batchList.value) {
    if (item.status === 'done' && item.waveformData && item.waveformData.length > 0) {
      const canvas = batchWaveformRefs[item.id]
      if (canvas) drawBatchWaveform(canvas, item.waveformData)
    }
  }
}

// 监听批量列表变化，自动绘制波形图
// 用字符串拼接监听避免 deep:true 的性能开销
watch(
  () => batchList.value.map(it => `${it.id}:${it.status}:${it.waveformData ? it.waveformData.length : 0}`).join(','),
  () => {
    nextTick(() => redrawAllBatchWaveforms())
  }
)

// 窗口大小变化时重绘波形
const onBatchResize = () => redrawAllBatchWaveforms()

// 单个视频提取音频（批量模式专用）
// 独立创建 video 元素和 AudioContext，处理完成后释放
// 不使用裁剪范围，提取整个视频时长
// 返回 { blob: 音频 Blob, waveform: 波形数据 }
async function extractSingleVideo(item: BatchItem): Promise<{ blob: Blob; waveform: number[] }> {
  // 创建独立的 video 元素
  const video = document.createElement('video')
  video.src = URL.createObjectURL(item.file)
  video.crossOrigin = 'anonymous'
  video.muted = false
  video.volume = 1

  try {
    // 等待元数据加载
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve()
      video.onerror = () => reject(new Error('视频加载失败'))
      // 超时保护
      setTimeout(() => reject(new Error('视频加载超时')), 30000)
    })
    const duration = video.duration
    if (!isFinite(duration) || duration <= 0) {
      throw new Error('视频时长无效')
    }
    item.duration = duration

    // seek 到 0
    video.currentTime = 0
    await new Promise<void>((resolve) => {
      const onSeeked = () => { video.removeEventListener('seeked', onSeeked); resolve() }
      video.addEventListener('seeked', onSeeked)
    })

    // 独立 AudioContext + GainNode + MediaStreamDestination
    const audioCtx = new AudioContext()
    try {
      if (audioCtx.state === 'suspended') await audioCtx.resume()
      const sourceNode = audioCtx.createMediaElementSource(video)
      const gainNode = audioCtx.createGain()
      gainNode.gain.value = extractVolume.value / 100
      const destNode = audioCtx.createMediaStreamDestination()
      sourceNode.connect(gainNode)
      gainNode.connect(destNode)

      // 选择 mimeType
      let mimeType = ''
      if (exportFormat.value === 'ogg') {
        mimeType = 'audio/ogg;codecs=vorbis'
        if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/ogg'
      } else if (exportFormat.value === 'webm') {
        mimeType = 'audio/webm;codecs=opus'
        if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/webm'
      } else {
        mimeType = 'audio/webm;codecs=opus'
        if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = 'audio/webm'
      }
      if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = ''

      const mediaRecorder = mimeType
        ? new MediaRecorder(destNode.stream, { mimeType })
        : new MediaRecorder(destNode.stream)
      const chunks: Blob[] = []
      mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }

      const stopped = new Promise<Blob>((resolve) => {
        mediaRecorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'audio/webm' }))
      })

      // 播放结束自动停止
      const onTimeUpdate = () => {
        if (video.currentTime >= duration) {
          video.pause()
          if (mediaRecorder.state !== 'inactive') mediaRecorder.stop()
        }
      }
      video.addEventListener('timeupdate', onTimeUpdate)

      mediaRecorder.start(100)
      await video.play()
      const webmBlob = await stopped
      video.removeEventListener('timeupdate', onTimeUpdate)

      if (!webmBlob || webmBlob.size === 0) {
        throw new Error('录制的音频为空')
      }

      // 按格式编码
      let finalBlob: Blob
      let waveform: number[] = []
      if (exportFormat.value === 'wav') {
        const arrayBuffer = await webmBlob.arrayBuffer()
        const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
        if (!audioBuffer || audioBuffer.numberOfChannels === 0) {
          throw new Error('音频解码失败')
        }
        finalBlob = encodeAudioBufferToWav(audioBuffer)
        // 复用已解码的 audioBuffer 生成波形数据
        waveform = generateWaveformFromBuffer(audioBuffer)
      } else if (exportFormat.value === 'mp3') {
        const arrayBuffer = await webmBlob.arrayBuffer()
        const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
        if (!audioBuffer || audioBuffer.numberOfChannels === 0) {
          throw new Error('音频解码失败')
        }
        finalBlob = encodeAudioBufferToMp3(audioBuffer)
        // 复用已解码的 audioBuffer 生成波形数据
        waveform = generateWaveformFromBuffer(audioBuffer)
      } else {
        // ogg / webm 直接使用
        finalBlob = webmBlob
        // 单独解码一次生成波形数据（失败不影响主流程）
        try {
          const ab = await webmBlob.arrayBuffer()
          const buf = await audioCtx.decodeAudioData(ab)
          waveform = generateWaveformFromBuffer(buf)
        } catch { /* 波形生成失败忽略 */ }
      }
      return { blob: finalBlob, waveform }
    } finally {
      // 释放 AudioContext
      try { await audioCtx.close() } catch {}
    }
  } finally {
    // 释放 video 资源
    video.pause()
    if (video.src) URL.revokeObjectURL(video.src)
    video.src = ''
  }
}

// 批量提取：串行处理所有 pending 任务
async function extractBatchAll() {
  const pendingItems = batchList.value.filter(it => it.status === 'pending')
  if (pendingItems.length === 0) {
    toast('没有待处理的视频', 'warning')
    return
  }
  // MP3 格式需预加载 lamejs
  if (exportFormat.value === 'mp3') {
    loading(true, '正在加载 MP3 编码库...')
    const ok = await loadLamejs()
    loading(false)
    if (!ok) {
      toast('MP3 编码库加载失败，已切换为 WAV 格式', 'warning')
      exportFormat.value = 'wav'
    }
  }

  isBatchProcessing.value = true
  batchProgress.value = 0
  const total = pendingItems.length
  let done = 0

  for (const item of pendingItems) {
    // 通过索引获取 reactive proxy（避免直接修改原始对象导致 UI 不刷新）
    const idx = batchList.value.findIndex(it => it.id === item.id)
    if (idx < 0) continue
    const proxy = batchList.value[idx]
    proxy.status = 'processing'
    proxy.errorMsg = undefined
    setStatus(`正在提取：${proxy.name}（${done + 1}/${total}）`)
    try {
      const { blob, waveform } = await extractSingleVideo(proxy)
      proxy.resultBlob = blob
      proxy.resultSize = blob.size
      proxy.resultUrl = URL.createObjectURL(blob)
      proxy.waveformData = waveform
      proxy.status = 'done'
    } catch (e) {
      proxy.status = 'failed'
      proxy.errorMsg = (e as Error).message
      toast(`提取失败：${proxy.name}`, 'error')
    }
    done++
    batchProgress.value = Math.round((done / total) * 100)
  }

  isBatchProcessing.value = false
  const successCount = batchList.value.filter(it => it.status === 'done').length
  const failCount = batchList.value.filter(it => it.status === 'failed').length
  if (failCount === 0) {
    toast(`批量提取完成，共 ${successCount} 个`, 'success')
  } else {
    toast(`完成：成功 ${successCount} 个，失败 ${failCount} 个`, 'warning')
  }
  setStatus(`批量提取完成：成功 ${successCount}，失败 ${failCount}`)
}

// 清空批量模式状态
function resetBatchState() {
  batchList.value.forEach(it => {
    if (it.resultUrl) URL.revokeObjectURL(it.resultUrl)
  })
  batchList.value = []
  batchProgress.value = 0
  isBatchProcessing.value = false
}

// ============ 状态重置 ============
function resetState() {
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  if (audioUrl.value) URL.revokeObjectURL(audioUrl.value)
  videoFile.value = null
  videoUrl.value = ''
  videoDuration.value = 0
  videoWidth.value = 0
  videoHeight.value = 0
  hasAudioTrack.value = false
  errorMessage.value = ''
  rangeStart.value = 0
  rangeEnd.value = 0
  currentTime.value = 0
  audioUrl.value = ''
  audioBlob.value = null
  audioSize.value = 0
  audioDuration.value = 0
  extractProgress.value = 0
  isExtracting.value = false
  isPlaying.value = false
  vizPlaying.value = false
  cleanupVisualization()
}

onMounted(() => {
  // 注册窗口大小变化监听，重绘批量波形图
  window.addEventListener('resize', onBatchResize)
})

onUnmounted(() => {
  // 移除 resize 监听
  window.removeEventListener('resize', onBatchResize)
  resetState()
  resetBatchState()
  // 关闭缓存的 AudioContext（释放音频资源）
  // 关键：sourceNode 与 ctx 绑定，必须 close ctx 才能彻底释放
  if (mediaElementCtx) {
    try { mediaElementCtx.close() } catch {}
    mediaElementCtx = null
    mediaElementSource = null
  }
})
</script>

<template>
  <div class="flex flex-col flex-1 overflow-auto px-5 py-4">
    <!-- 页面标题与帮助按钮 -->
    <div class="flex items-center justify-between mb-4">
      <div>
        <h2 class="text-xl font-bold text-af-ink">{{ t('videoToAudio') }}</h2>
        <p class="text-xs text-af-muted mt-1">从视频提取音频，支持裁剪、音量调整与多格式导出</p>
      </div>
      <div class="flex items-center gap-3">
        <!-- 单文件 / 批量模式切换 -->
        <div class="flex items-center gap-1 bg-af-surface border border-af-rule rounded-lg p-0.5">
          <button
            class="px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
            :class="workMode === 'single' ? 'bg-af-accent text-white' : 'text-af-muted hover:text-af-ink'"
            :disabled="isExtracting || isBatchProcessing"
            @click="workMode = 'single'"
          >单文件模式</button>
          <button
            class="px-3 py-1.5 rounded-md text-xs font-medium transition-colors"
            :class="workMode === 'batch' ? 'bg-af-accent text-white' : 'text-af-muted hover:text-af-ink'"
            :disabled="isExtracting || isBatchProcessing"
            @click="workMode = 'batch'"
          >批量模式</button>
        </div>
        <HelpBtn text="<p><b>单文件模式</b></p><p>1. 上传单个视频文件</p><p>2. 拖动进度条两端的滑块设置裁剪范围</p><p>3. 调整音量（100=原音量，可放大或衰减）</p><p>4. 选择导出格式，点击「提取音频」</p><p>5. 完成后可试听和下载</p><p><b>批量模式</b></p><p>1. 一次性选择多个视频文件</p><p>2. 设置音量和导出格式（提取每个视频的完整音频）</p><p>3. 点击「批量提取」串行处理所有视频</p><p>4. 完成后可单独下载或打包 ZIP 下载</p>" />
      </div>
    </div>

    <!-- ===== 批量模式 ===== -->
    <template v-if="workMode === 'batch'">
      <!-- 上传区域（无文件时显示） -->
      <div v-if="batchList.length === 0" class="bg-af-surface border border-af-rule rounded-xl p-5">
        <UploadZone
          accept="video/*"
          :multiple="true"
          prompt="点击或拖拽多个视频文件到此处"
          hint="支持批量导入视频文件，串行提取音频"
          @files="handleBatchUpload"
        />
      </div>

      <!-- 批量任务列表 -->
      <div v-else class="flex flex-col gap-4">
        <!-- 顶部操作栏 -->
        <div class="bg-af-surface border border-af-rule rounded-xl p-4">
          <div class="flex items-center justify-between mb-3">
            <div class="flex items-center gap-3">
              <span class="text-sm font-medium text-af-ink">批量任务列表</span>
              <span class="text-xs text-af-muted">
                共 {{ batchList.length }} 个 ·
                待处理 {{ batchList.filter(it => it.status === 'pending').length }} ·
                完成 {{ batchList.filter(it => it.status === 'done').length }} ·
                失败 {{ batchList.filter(it => it.status === 'failed').length }}
              </span>
            </div>
            <div class="flex items-center gap-2">
              <button class="btn-secondary btn-sm" :disabled="isBatchProcessing" @click="batchReupload">追加文件</button>
              <button class="btn-secondary btn-sm" :disabled="isBatchProcessing" @click="clearBatchList">清空</button>
            </div>
          </div>
          <!-- 音量与格式快捷设置 -->
          <div class="grid grid-cols-2 gap-4 mb-3">
            <div class="form-group">
              <label class="form-label flex items-center justify-between">
                <span>音量增益</span>
                <span class="text-xs text-af-accent font-mono">{{ extractVolume }}%</span>
              </label>
              <input v-model.number="extractVolume" type="range" min="0" max="200" step="10" class="w-full accent-af-accent h-1" :disabled="isBatchProcessing" />
            </div>
            <div class="form-group">
              <label class="form-label">导出格式</label>
              <select v-model="exportFormat" class="form-select" :disabled="isBatchProcessing">
                <option value="wav">WAV（无损 PCM）</option>
                <option value="mp3">MP3（通用）</option>
                <option value="ogg">OGG（Vorbis）</option>
                <option value="webm">WebM（Opus）</option>
              </select>
            </div>
          </div>
          <!-- 批量操作按钮 -->
          <div class="flex items-center gap-2">
            <button
              class="btn-primary flex-1"
              :disabled="isBatchProcessing || batchList.filter(it => it.status === 'pending').length === 0"
              @click="extractBatchAll"
            >
              <span v-if="isBatchProcessing">批量提取中... {{ batchProgress }}%</span>
              <span v-else>批量提取音频（{{ batchList.filter(it => it.status === 'pending').length }} 个待处理）</span>
            </button>
            <button
              class="btn-secondary"
              :disabled="batchList.filter(it => it.status === 'done').length === 0"
              @click="downloadBatchAll"
            >打包下载 ZIP</button>
            <button
              class="btn-secondary"
              :disabled="batchList.filter(it => it.status === 'done').length === 0"
              @click="sendAllToAudioProcess"
              title="将所有已提取完成的音频一键转入音频处理"
            >一键转音频处理</button>
          </div>
          <!-- 批量进度条 -->
          <div v-if="isBatchProcessing" class="mt-3 w-full h-2 bg-af-bg rounded-full overflow-hidden">
            <div class="h-full bg-af-accent transition-all" :style="{ width: batchProgress + '%' }"></div>
          </div>
        </div>

        <!-- 追加文件：拖拽上传区域，便于在已有列表下方继续批量追加视频 -->
        <div class="bg-af-surface border border-af-rule rounded-xl p-3">
          <UploadZone
            accept="video/*"
            :multiple="true"
            prompt="拖拽视频文件到此处继续追加"
            hint="支持批量追加视频文件，自动加入任务列表"
            @files="handleBatchUpload"
          />
        </div>

        <!-- 任务列表 -->
        <div class="bg-af-surface border border-af-rule rounded-xl p-4">
          <div class="space-y-2">
            <div
              v-for="item in batchList"
              :key="item.id"
              class="p-3 rounded-lg border border-af-rule bg-af-bg/50 hover:border-af-accent/50 transition-colors"
            >
              <!-- 第一行：状态、文件信息、操作按钮 -->
              <div class="flex items-center gap-3">
                <!-- 状态标识 -->
                <div class="shrink-0 w-8 h-8 flex items-center justify-center rounded-full text-xs font-medium"
                  :class="{
                    'bg-af-muted/20 text-af-muted': item.status === 'pending',
                    'bg-af-accent/20 text-af-accent animate-pulse': item.status === 'processing',
                    'bg-green-500/20 text-green-500': item.status === 'done',
                    'bg-red-500/20 text-red-500': item.status === 'failed',
                  }">
                  <span v-if="item.status === 'pending'">⏳</span>
                  <span v-else-if="item.status === 'processing'">⚙</span>
                  <span v-else-if="item.status === 'done'">✓</span>
                  <span v-else>✗</span>
                </div>
                <!-- 文件信息 -->
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2">
                    <template v-if="renameId === item.id">
                      <input
                        :id="'v-rename-' + item.id"
                        v-model="renameDraft"
                        type="text"
                        class="bg-af-bg border border-af-accent rounded px-1.5 py-0.5 text-sm text-af-ink flex-1 min-w-0 focus:outline-none"
                        @keyup.enter="commitRename(item)"
                        @keyup.esc="cancelRename"
                        @blur="commitRename(item)"
                      />
                    </template>
                    <template v-else>
                      <span class="text-sm font-medium text-af-ink truncate">{{ item.name }}</span>
                      <button
                        class="text-af-muted hover:text-af-accent shrink-0"
                        @click="startRename(item)"
                        title="重命名"
                      >✎</button>
                    </template>
                    <span class="text-[11px] text-af-muted shrink-0">{{ formatBytes(item.file.size) }}</span>
                    <span v-if="item.duration > 0" class="text-[11px] text-af-muted shrink-0">· {{ formatTime(item.duration) }}</span>
                  </div>
                  <!-- 状态/错误信息 -->
                  <div class="text-xs mt-0.5" :class="item.status === 'failed' ? 'text-red-500' : 'text-af-muted'">
                    <span v-if="item.status === 'pending'">等待处理</span>
                    <span v-else-if="item.status === 'processing'">正在提取音频...</span>
                    <span v-else-if="item.status === 'done'">已提取 · {{ formatBytes(item.resultSize) }} · {{ exportFormat.toUpperCase() }}</span>
                    <span v-else>失败：{{ item.errorMsg }}</span>
                  </div>
                </div>
                <!-- 操作按钮 -->
                <div class="shrink-0 flex items-center gap-2">
                  <!-- 下载（已完成） -->
                  <button v-if="item.status === 'done'" class="btn-secondary btn-sm" @click="downloadBatchItem(item)">下载</button>
                  <!-- 转入音频处理（已完成） -->
                  <button v-if="item.status === 'done'" class="btn-secondary btn-sm" @click="sendToAudioProcess(item)" title="转入音频处理进行裁剪/降噪/音量统一">转音频处理</button>
                  <!-- 移除（非处理中） -->
                  <button v-if="item.status !== 'processing'" class="text-af-muted hover:text-red-500 text-sm px-2" @click="removeBatchItem(item.id)" title="移除">✕</button>
                </div>
              </div>
              <!-- 第二行：波形图 + 试听控件（仅 done 状态且有波形数据时显示） -->
              <div v-if="item.status === 'done' && item.waveformData && item.waveformData.length > 0" class="w-full mt-2 flex items-center gap-3">
                <!-- 波形图 canvas -->
                <canvas
                  :ref="(el: any) => { if (el) batchWaveformRefs[item.id] = el as HTMLCanvasElement }"
                  class="flex-1 block rounded"
                  style="height: 40px;"
                ></canvas>
                <!-- 试听控件 -->
                <audio v-if="item.resultUrl" :src="item.resultUrl" controls class="h-8 w-48 shrink-0"></audio>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 隐藏的批量文件输入框 -->
      <input
        ref="batchFileInput"
        type="file"
        accept="video/*"
        multiple
        class="hidden"
        @change="(e: Event) => handleBatchUpload((e.target as HTMLInputElement).files)"
      />
    </template>

    <!-- ===== 单文件模式（原有逻辑） ===== -->
    <template v-else>

    <!-- 上传区域 -->
    <div v-if="!videoUrl" class="bg-af-surface border border-af-rule rounded-xl p-5">
      <UploadZone
        accept="video/*"
        :hint="t('uploadVideoHint') || '点击或拖拽视频文件到此处'"
        @files="handleFileUpload"
      />
    </div>

    <!-- 视频已加载后的操作界面 -->
    <div v-else class="flex flex-col gap-4">
      <!-- 视频预览区 -->
      <div class="bg-af-surface border border-af-rule rounded-xl p-4">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-3 min-w-0">
            <span class="text-af-accent text-lg">🎬</span>
            <div class="min-w-0">
              <div class="text-sm font-medium text-af-ink truncate">{{ videoFile?.name }}</div>
              <div class="text-xs text-af-muted mt-0.5">
                {{ videoWidth }}×{{ videoHeight }} · {{ formattedDuration }}
                <span v-if="videoFile" class="ml-2">{{ formatBytes(videoFile.size) }}</span>
              </div>
            </div>
          </div>
          <button class="btn-secondary btn-sm" @click="reupload">{{ t('reupload') || '重新上传' }}</button>
        </div>
        <!-- 视频预览 -->
        <div class="bg-black rounded-lg overflow-hidden mb-3 relative">
          <video
            ref="previewVideo"
            :src="videoUrl"
            class="w-full max-h-[40vh] object-contain"
            @loadedmetadata="onVideoLoadedMetadata"
            @error="onVideoError"
            @play="onPlay"
            @pause="onPause"
            @timeupdate="onTimeUpdate"
          ></video>
        </div>
        <!-- 播放控制 -->
        <div class="flex items-center gap-3 mb-3">
          <button class="btn-secondary btn-sm w-8 h-8 flex items-center justify-center p-0" @click="togglePlay">
            <span v-if="!isPlaying">▶</span>
            <span v-else>⏸</span>
          </button>
          <span class="text-xs text-af-muted font-mono">{{ formattedCurrentTime }} / {{ formattedDuration }}</span>
          <div class="flex-1"></div>
          <label class="text-xs text-af-muted flex items-center gap-2">
            <span>音量</span>
            <input v-model.number="previewVolume" type="range" min="0" max="100" class="w-24 accent-af-accent h-1" />
            <span class="font-mono w-8 text-right">{{ previewVolume }}%</span>
          </label>
        </div>
        <!-- 播放进度条（点击定位，限制在裁剪范围内）-->
        <div
          class="relative h-2.5 bg-af-bg rounded-full cursor-pointer select-none mb-3"
          @click="onProgressClick"
        >
          <div
            class="absolute top-0 left-0 h-full bg-af-accent rounded-full pointer-events-none"
            :style="{ width: currentTimePercent + '%' }"
          ></div>
          <div
            class="absolute top-0 h-full w-0.5 bg-white pointer-events-none"
            :style="{ left: currentTimePercent + '%' }"
          ></div>
        </div>
        <!-- 时间范围进度条（含裁剪手柄）-->
        <div class="space-y-2">
          <div class="text-xs text-af-muted">音频裁剪范围</div>
          <!-- 进度条容器 -->
          <div
            class="relative h-8 bg-af-bg rounded-full cursor-pointer select-none"
            @click="onProgressClick"
          >
            <!-- 已播放进度（蓝色）-->
            <div
              class="absolute top-0 left-0 h-full bg-af-accent/30 rounded-full pointer-events-none"
              :style="{ width: currentTimePercent + '%' }"
            ></div>
            <!-- 选中的裁剪区域（高亮）-->
            <div
              class="absolute top-0 h-full bg-af-accent/50 rounded-full pointer-events-none"
              :style="{ left: rangeStartPercent + '%', width: (rangeEndPercent - rangeStartPercent) + '%' }"
            ></div>
            <!-- 当前播放位置指针 -->
            <div
              class="absolute top-0 h-full w-0.5 bg-white pointer-events-none"
              :style="{ left: currentTimePercent + '%' }"
            ></div>
            <!-- 起始拖动手柄 -->
            <div
              class="absolute top-1/2 -translate-y-1/2 w-4 h-8 bg-af-accent rounded cursor-ew-resize shadow-md z-10"
              :class="isDraggingRangeStart ? 'ring-2 ring-white' : ''"
              :style="{ left: `calc(${rangeStartPercent}% - 8px)` }"
              @mousedown="onRangeStartMouseDown"
              title="拖动调整起始时间"
            ></div>
            <!-- 结束拖动手柄 -->
            <div
              class="absolute top-1/2 -translate-y-1/2 w-4 h-8 bg-af-accent rounded cursor-ew-resize shadow-md z-10"
              :class="isDraggingRangeEnd ? 'ring-2 ring-white' : ''"
              :style="{ left: `calc(${rangeEndPercent}% - 8px)` }"
              @mousedown="onRangeEndMouseDown"
              title="拖动调整结束时间"
            ></div>
          </div>
          <!-- 起止时间数字输入与预览按钮 -->
          <div class="flex items-center gap-3 flex-wrap">
            <div class="flex items-center gap-2">
              <label class="text-xs text-af-muted">起始</label>
              <input
                v-model.number="rangeStart"
                type="number"
                min="0"
                :max="videoDuration"
                step="0.001"
                class="form-input w-28 text-xs"
              />
              <span class="text-[11px] text-af-muted font-mono">{{ formatTime(rangeStart) }}</span>
            </div>
            <div class="flex items-center gap-2">
              <label class="text-xs text-af-muted">结束</label>
              <input
                v-model.number="rangeEnd"
                type="number"
                min="0"
                :max="videoDuration"
                step="0.001"
                class="form-input w-28 text-xs"
              />
              <span class="text-[11px] text-af-muted font-mono">{{ formatTime(rangeEnd) }}</span>
            </div>
            <button class="btn-secondary btn-sm" @click="previewSelectedRange">
              {{ isPlaying ? '↻ 重新试听' : '▶ 试听选中片段' }}
            </button>
            <div class="text-xs text-af-muted">
              片段时长：<span class="text-af-ink font-mono">{{ formattedExtractDuration }}</span>
            </div>
          </div>
        </div>
        <!-- 音频轨道状态 -->
        <div class="flex items-center gap-2 text-xs mt-3">
          <span class="text-af-muted">音频轨道：</span>
          <span v-if="hasAudioTrack" class="px-2 py-0.5 rounded bg-green-500/20 text-green-500">已检测</span>
          <span v-else class="px-2 py-0.5 rounded bg-red-500/20 text-red-500">无音频</span>
        </div>
        <!-- 错误提示 -->
        <div v-if="errorMessage" class="mt-3 px-3 py-2 rounded-md bg-red-500/10 border border-red-500/30 text-xs text-red-500">
          {{ errorMessage }}
        </div>
      </div>

      <!-- 提取设置 -->
      <div class="bg-af-surface border border-af-rule rounded-xl p-4">
        <div class="text-sm font-medium text-af-ink mb-3">提取与导出设置</div>
        <!-- 音量增益 -->
        <div class="form-group mb-4">
          <label class="form-label flex items-center justify-between">
            <span>音量增益</span>
            <span class="text-xs text-af-accent font-mono">{{ extractVolume }}%</span>
          </label>
          <input
            v-model.number="extractVolume"
            type="range"
            min="0"
            max="200"
            step="10"
            class="w-full accent-af-accent h-1"
          />
          <div class="text-[11px] text-af-muted mt-1">100% = 原音量 · &gt;100% 放大 · &lt;100% 衰减</div>
        </div>
        <!-- 导出格式与文件名 -->
        <div class="grid grid-cols-2 gap-4 mb-4">
          <div class="form-group">
            <label class="form-label">导出格式</label>
            <select v-model="exportFormat" class="form-select">
              <option value="wav">WAV（无损 PCM，兼容性好）</option>
              <option value="mp3">MP3（有损，通用性强）</option>
              <option value="ogg">OGG（Vorbis，体积小）</option>
              <option value="webm">WebM（Opus，体积最小）</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">文件名</label>
            <input v-model="exportName" type="text" class="form-input" />
          </div>
        </div>
        <!-- 格式说明 -->
        <div class="text-[11px] text-af-muted mb-4">
          <span v-if="exportFormat === 'mp3'">提示：MP3 编码库需从 CDN 加载，首次使用会有短暂等待</span>
          <span v-else-if="exportFormat === 'ogg'">提示：OGG 格式由浏览器原生录制，部分浏览器可能不支持</span>
          <span v-else-if="exportFormat === 'webm'">提示：WebM 格式由浏览器原生录制，体积最小</span>
          <span v-else>提示：WAV 为无损 PCM 格式，所有播放器均支持</span>
        </div>
        <!-- 提取按钮 -->
        <button
          class="btn-primary w-full"
          :disabled="isExtracting || !hasAudioTrack || rangeEnd <= rangeStart"
          @click="extractAudio"
        >
          <span v-if="isExtracting">提取中... {{ extractProgress }}%</span>
          <span v-else>提取音频</span>
        </button>
        <!-- 进度条 -->
        <div v-if="isExtracting" class="mt-3 w-full h-2 bg-af-bg rounded-full overflow-hidden">
          <div class="h-full bg-af-accent transition-all" :style="{ width: extractProgress + '%' }"></div>
        </div>
      </div>

      <!-- 提取结果 -->
      <div v-if="audioUrl" class="bg-af-surface border border-af-rule rounded-xl p-4">
        <div class="text-sm font-medium text-af-ink mb-3">提取结果</div>
        <div class="flex items-center justify-between mb-3 text-xs text-af-muted">
          <span>大小：{{ formatBytes(audioSize) }}</span>
          <span>格式：{{ exportFormat.toUpperCase() }}</span>
          <span>时长：{{ formatTime(audioDuration) }}</span>
        </div>
        <!-- 音频播放器（音频预览）-->
        <audio ref="resultAudioEl" :src="audioUrl" controls class="w-full mb-3" @play="onAudioPlay" @pause="onAudioPause" @ended="onAudioEnded"></audio>
        <!-- 频谱可视化 -->
        <div class="relative mb-3 rounded-lg overflow-hidden border border-af-rule">
          <canvas ref="vizCanvas" class="w-full block"></canvas>
          <div v-if="!vizPlaying" class="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span class="text-xs text-af-muted bg-af-surface/80 px-2 py-1 rounded">频谱可视化（播放时生效）</span>
          </div>
        </div>
        <!-- 下载按钮 -->
        <button class="btn-primary w-full" @click="downloadAudio">
          下载音频 ({{ exportFormat.toUpperCase() }})
        </button>
      </div>
    </div>

    <!-- 隐藏的视频元素（仅用于提取音频，不显示画面）-->
    <video
      ref="hiddenVideo"
      :src="videoUrl"
      crossorigin="anonymous"
      preload="metadata"
      class="hidden"
    ></video>
    <!-- 隐藏的文件输入框（用于重新上传） -->
    <input
      ref="fileInput"
      type="file"
      accept="video/*"
      class="hidden"
      @change="(e: Event) => handleFileUpload((e.target as HTMLInputElement).files)"
    />
    </template>
  </div>
</template>

<style scoped>
/* 页面级局部样式，优先使用 Tailwind */
</style>
