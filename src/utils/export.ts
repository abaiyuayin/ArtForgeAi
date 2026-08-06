// 导入 GIF 编码库与文件保存工具
import GIF from 'gif.js'
// 将 GIF worker 脚本作为静态资源打包，避免依赖外部 CDN（离线 / 内网环境下也能导出）
import gifWorkerUrl from 'gif.js/dist/gif.worker.js?url'
import { saveAs } from 'file-saver'
// jszip 在 zip 导出时动态导入，避免与资源库导出重复静态打包

/**
 * 将字节数格式化为人类可读的字符串（B / KB / MB）。
 */
export function formatBytes(b: number): string {
  if (b < 1024) return b + ' B'
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB'
  return (b / 1024 / 1024).toFixed(2) + ' MB'
}

/**
 * 检测当前浏览器是否支持 WebP 编码。
 */
function detectWebPSupport(): boolean {
  try {
    const c = document.createElement('canvas')
    return c.toDataURL('image/webp').startsWith('data:image/webp')
  } catch {
    return false
  }
}

const webpSupported = detectWebPSupport()

/**
 * 根据压缩等级返回导出使用的编码格式、缩放比例与质量。
 * - none: 不压缩，原始尺寸 PNG
 * - low/medium/high: 使用 WebP（若浏览器支持）或 JPEG 有损压缩，
 *   等级越高质量越低、文件越小；同时保留一定缩放以进一步减小体积。
 */
export function compressionQuality(level: 'none' | 'low' | 'medium' | 'high'): { type: string; scale: number; quality: number; label: string } {
  switch (level) {
    case 'none': return { type: 'image/png', scale: 1, quality: 1, label: '无压缩' }
    case 'low': return { type: webpSupported ? 'image/webp' : 'image/jpeg', scale: 0.9, quality: 0.85, label: '低压缩' }
    case 'medium': return { type: webpSupported ? 'image/webp' : 'image/jpeg', scale: 0.75, quality: 0.6, label: '中压缩' }
    case 'high': return { type: webpSupported ? 'image/webp' : 'image/jpeg', scale: 0.5, quality: 0.4, label: '高压缩' }
    default: return { type: 'image/png', scale: 1, quality: 1, label: '无压缩' }
  }
}

/**
 * 将 dataURL 转换为 Blob。
 */
export function dataUrlToBlob(url: string): Blob {
  // 拆分 MIME 声明与 Base64 数据
  const arr = url.split(',')
  const mime = arr[0].match(/:(.*?);/)?.[1] || 'image/png'
  const bstr = atob(arr[1])
  let n = bstr.length
  const u8arr = new Uint8Array(n)
  // 将 Base64 解码后的字符转换为 Uint8Array
  while (n--) u8arr[n] = bstr.charCodeAt(n)
  return new Blob([u8arr], { type: mime })
}

/**
 * 加载图像并返回 HTMLImageElement。
 */
export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}

/**
 * 对 Canvas 像素数据应用锐化卷积核。
 * intensity 范围 0-100，0 表示无锐化。
 * 核元素之和恒为 1，避免整体亮度变化；强度越大边缘反差越大。
 */
function applySharpen(ctx: CanvasRenderingContext2D, w: number, h: number, intensity: number) {
  if (intensity <= 0 || w < 3 || h < 3) return
  const imageData = ctx.getImageData(0, 0, w, h)
  const data = imageData.data
  const amount = intensity / 100 // 0 → 恒等，100 → 强锐化
  // 3×3 卷积核：中心 1+8a，四周 -a，总和为 1
  const kernel = [-amount, -amount, -amount, -amount, 1 + 8 * amount, -amount, -amount, -amount, -amount]
  const copy = new Uint8ClampedArray(data)
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4
      for (let c = 0; c < 3; c++) {
        let sum = 0
        for (let ky = -1; ky <= 1; ky++)
          for (let kx = -1; kx <= 1; kx++)
            sum += copy[((y + ky) * w + (x + kx)) * 4 + c] * kernel[(ky + 1) * 3 + (kx + 1)]
        data[i + c] = Math.max(0, Math.min(255, sum))
      }
    }
  }
  ctx.putImageData(imageData, 0, 0)
}

/**
 * 将一帧图像按压缩等级缩放并编码后输出。
 * 无压缩时导出 PNG 原图；有压缩时使用 WebP / JPEG 有损编码，确保文件体积真正减小。
 * sharpen: 锐化强度 0-100，0 为不锐化。
 */
export async function resizeExportFrame(
  url: string,
  w: number,
  h: number,
  compression: 'none' | 'low' | 'medium' | 'high',
  sharpen = 0
): Promise<string> {
  const img = await loadImage(url)
  const q = compressionQuality(compression)
  const outW = Math.max(1, Math.round(w * q.scale))
  const outH = Math.max(1, Math.round(h * q.scale))
  const c = document.createElement('canvas')
  c.width = outW
  c.height = outH
  const ctx = c.getContext('2d')!
  // 使用非平滑缩放可保持像素画风格，避免插值产生杂色导致 PNG 变大
  ctx.imageSmoothingEnabled = q.scale === 1 || q.type === 'image/png'
  // 等比缩放 + 居中绘制：保持原始宽高比，避免帧被拉扁/拉伸
  // 计算等比缩放后的实际绘制尺寸（取宽高约束中较小者，确保完整显示）
  const srcW = img.naturalWidth || outW
  const srcH = img.naturalHeight || outH
  const scale = Math.min(outW / srcW, outH / srcH)
  const drawW = Math.round(srcW * scale)
  const drawH = Math.round(srcH * scale)
  const drawX = Math.round((outW - drawW) / 2)
  const drawY = Math.round((outH - drawH) / 2)
  ctx.drawImage(img, drawX, drawY, drawW, drawH)
  // 如果启用锐化，在缩放后应用
  applySharpen(ctx, outW, outH, sharpen)
  // 无压缩用 PNG，否则用压缩格式
  return q.quality < 1 ? c.toDataURL(q.type, q.quality) : c.toDataURL('image/png')
}

/**
 * 准备导出帧：按压缩等级缩放并编码（无压缩用 PNG，压缩用 WebP/JPEG），
 * 返回处理后的帧以及原始/新尺寸对比。为避免“越压越大”，当单帧压缩后
 * 体积反而大于原图时，自动回退到原图。
 */
export async function prepareExportFrames(
  frames: { url: string }[],
  w: number,
  h: number,
  compression: 'none' | 'low' | 'medium' | 'high',
  sharpen = 0
): Promise<{ frames: { url: string; width: number; height: number }[]; origSize: number; newSize: number }> {
  const q = compressionQuality(compression)
  const outW = Math.max(1, Math.round(w * q.scale))
  const outH = Math.max(1, Math.round(h * q.scale))
  let origSize = 0
  let newSize = 0
  const out: { url: string; width: number; height: number }[] = []
  for (const f of frames) {
    // 统计原始帧总大小
    const origBlob = dataUrlToBlob(f.url)
    origSize += origBlob.size
    // 缩放、压缩并可选锐化后统计新大小
    let url = await resizeExportFrame(f.url, w, h, compression, sharpen)
    let size = dataUrlToBlob(url).size
    // 若压缩后反而更大，则回退原图，确保“压缩”不会增加体积
    if (compression !== 'none' && size > origBlob.size) {
      url = f.url
      size = origBlob.size
    }
    newSize += size
    out.push({ url, width: outW, height: outH })
  }
  return { frames: out, origSize, newSize }
}

/**
 * 将帧序列合成为 WebM 视频（使用 MediaRecorder）。
 * 自动检测浏览器支持的编码器，优先 vp8，其次任何 webm 编码器。
 */
export function framesToVideo(frames: { url: string; width: number; height: number }[], delay = 100): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = document.createElement('canvas')
    c.width = frames[0].width
    c.height = frames[0].height
    // 从 canvas 捕获媒体流
    const stream = c.captureStream()
    // 检测浏览器支持的 video/webm 编码器
    let mimeType = 'video/webm'
    const codecs = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']
    for (const codec of codecs) {
      if (MediaRecorder.isTypeSupported(codec)) { mimeType = codec; break }
    }
    const rec = new MediaRecorder(stream, { mimeType })
    const chunks: Blob[] = []
    // 收集录制的数据块
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data) }
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: mimeType })
      resolve(URL.createObjectURL(blob))
    }
    rec.onerror = () => reject(new Error('视频编码失败，请尝试其他格式'))
    rec.start()
    let i = 0
    // 逐帧绘制到 canvas
    function addFrame() {
      if (i >= frames.length) { rec.stop(); return }
      const img = new Image()
      img.onload = () => {
        const ctx = c.getContext('2d')!
        ctx.clearRect(0, 0, c.width, c.height)
        ctx.drawImage(img, 0, 0)
        setTimeout(addFrame, delay)
      }
      img.onerror = reject
      img.src = frames[i++].url
    }
    addFrame()
  })
}

/**
 * 根据压缩等级返回 GIF 编码器质量参数（gif.js NeuQuant 采样因子）。
 * 值越小质量越高、文件越大；值越大质量越低、文件越小。
 */
function gifJsQuality(level: 'none' | 'low' | 'medium' | 'high'): number {
  switch (level) {
    case 'none': return 1
    case 'low': return 10
    case 'medium': return 20
    case 'high': return 30
    default: return 10
  }
}

/**
 * 将帧序列合成为 GIF（使用 gif.js）。
 */
export function framesToGif(
  frames: { url: string; width: number; height: number }[],
  delay = 100,
  compression: 'none' | 'low' | 'medium' | 'high' = 'none'
): Promise<{ url: string; size: number }> {
  return new Promise((resolve, reject) => {
    const gif = new GIF({
      workers: 2,
      quality: gifJsQuality(compression),
      width: frames[0].width,
      height: frames[0].height,
      workerScript: gifWorkerUrl,
    })
    let loaded = 0
    for (const f of frames) {
      const img = new Image()
      img.onload = () => {
        gif.addFrame(img, { delay })
        loaded++
        // 所有帧加载完成后开始渲染
        if (loaded === frames.length) gif.render()
      }
      img.onerror = reject
      img.src = f.url
    }
    gif.on('finished', (blob: Blob) => resolve({ url: URL.createObjectURL(blob), size: blob.size }))
    // gif.js 类型声明未包含 error 事件，但实际会触发；使用 any 绕过类型检查
    ;(gif as any).on('error', reject)
  })
}

/**
 * 生成 Sprite Sheet PNG 与元数据。
 * 支持传入归一化选项：归一化后每帧尺寸统一为 canvasW × canvasH，再合成精灵图。
 */
async function generateSpriteSheet(
  frames: { url: string; width: number; height: number }[],
  opts: { cols: number }
): Promise<{ url: string; width: number; height: number; cellW: number; cellH: number; cols: number; rows: number }> {
  const cols = opts.cols || 4
  const rows = Math.ceil(frames.length / cols)
  const cellW = frames[0]?.width || 64
  const cellH = frames[0]?.height || 64
  const c = document.createElement('canvas')
  c.width = cols * cellW
  c.height = rows * cellH
  const ctx = c.getContext('2d')!
  for (let i = 0; i < frames.length; i++) {
    const img = await loadImage(frames[i].url)
    ctx.drawImage(img, (i % cols) * cellW, Math.floor(i / cols) * cellH)
  }
  return { url: c.toDataURL('image/png'), width: c.width, height: c.height, cellW, cellH, cols, rows }
}

/**
 * 生成 Sprite Sheet JSON 元数据字符串。
 * 支持传入归一化元数据：归一化时新增 normalized/normalizationMode/normalizationOptions/anchor 字段及每帧 trim/scale/offset/anchor。
 */
function generateSpriteJson(
  name: string,
  frames: { url: string; width: number; height: number }[],
  opts: { cols: number; delay: number },
  normalizeMeta?: {
    mode: string
    options: Record<string, unknown>
    referenceHeight?: number
    frameMetas?: Array<{
      sourceBounds: { x: number; y: number; w: number; h: number }
      scale: number
      canvasOffset: { x: number; y: number }
      anchor: { x: number; y: number }
    }>
  }
): string {
  const cols = opts.cols || 4
  const rows = Math.ceil(frames.length / cols)
  const cellW = frames[0]?.width || 64
  const cellH = frames[0]?.height || 64
  const base: Record<string, unknown> = {
    name,
    frameCount: frames.length,
    columns: cols,
    rows,
    frameWidth: cellW,
    frameHeight: cellH,
    sheetWidth: cols * cellW,
    sheetHeight: rows * cellH,
    delay: opts.delay,
  }
  // 归一化时附加元数据（向后兼容：不归一化时不出现这些字段）
  if (normalizeMeta && normalizeMeta.frameMetas) {
    base.normalized = true
    base.normalizationMode = normalizeMeta.mode
    base.normalizationOptions = normalizeMeta.options
    base.referenceHeight = normalizeMeta.referenceHeight
    // 全局锚点取首帧锚点（统一画布下所有帧锚点位置相同）
    if (normalizeMeta.frameMetas[0]) {
      base.anchor = normalizeMeta.frameMetas[0].anchor
    }
  }
  const meta = {
    ...base,
    frames: frames.map((_, i) => {
      const fm = normalizeMeta?.frameMetas?.[i]
      const frameObj: Record<string, unknown> = {
        index: i,
        x: (i % cols) * cellW,
        y: Math.floor(i / cols) * cellH,
        width: cellW,
        height: cellH,
      }
      // 附加每帧归一化元数据（向后兼容）
      if (fm) {
        frameObj.trim = fm.sourceBounds
        frameObj.scale = fm.scale
        frameObj.offset = fm.canvasOffset
        frameObj.anchor = fm.anchor
      }
      return frameObj
    })
  }
  return JSON.stringify(meta, null, 2)
}

/**
 * 应用归一化处理：根据 opts.mode 分发到统一画布归一化或基准线缩放。
 * 返回归一化后的帧 URL 列表 + 元数据（用于增强 JSON）。
 */
async function applyNormalization(
  frames: { url: string }[],
  normalizeOpts: import('./spriteBounds').AnyNormalizeOptions
): Promise<{
  sheetFrames: { url: string; width: number; height: number }[]
  meta: { mode: string; options: Record<string, unknown>; referenceHeight?: number; frameMetas?: Array<{ sourceBounds: any; scale: number; canvasOffset: any; anchor: any }> }
}> {
  const spriteBounds = await import('./spriteBounds')
  const { urlToImageData, imageDataToDataURL, detectContentBounds } = spriteBounds
  const imgDataList = await Promise.all(frames.map(f => urlToImageData(f.url)))

  let normalized: import('./spriteBounds').NormalizedFrame[]
  let mode: string
  let options: Record<string, unknown>
  let referenceHeight: number | undefined

  if (normalizeOpts.mode === 'baseline') {
    // 基准线缩放模式
    const { normalizeByBaseline } = spriteBounds
    normalized = normalizeByBaseline(imgDataList, {
      canvasW: normalizeOpts.canvasW,
      canvasH: normalizeOpts.canvasH,
      targetHeight: normalizeOpts.targetHeight,
      baselineY: normalizeOpts.baselineY,
    })
    mode = 'baseline'
    options = {
      canvasW: normalizeOpts.canvasW,
      canvasH: normalizeOpts.canvasH,
      targetHeight: normalizeOpts.targetHeight,
      baselineY: normalizeOpts.baselineY,
    }
  } else {
    // 统一画布模式（默认）
    const { normalizeToUniformCanvas } = spriteBounds
    normalized = normalizeToUniformCanvas(imgDataList, normalizeOpts)
    mode = 'uniform-canvas'
    options = {
      canvasW: normalizeOpts.canvasW,
      canvasH: normalizeOpts.canvasH,
      scaleMode: normalizeOpts.scaleMode,
      align: normalizeOpts.align,
      padding: normalizeOpts.padding,
    }
    // 计算参考高度
    if (normalizeOpts.scaleMode === 'max') {
      const bounds = imgDataList.map(d => detectContentBounds(d))
      referenceHeight = Math.max(...bounds.map(b => b ? b.h : 1))
    } else if (normalizeOpts.scaleMode === 'fit') {
      referenceHeight = normalizeOpts.canvasH - normalizeOpts.padding * 2
    }
  }

  const sheetFrames = normalized.map(n => ({
    url: imageDataToDataURL(n.data),
    width: normalizeOpts.canvasW,
    height: normalizeOpts.canvasH,
  }))

  return {
    sheetFrames,
    meta: {
      mode,
      options,
      referenceHeight,
      frameMetas: normalized.map(n => ({
        sourceBounds: n.meta.sourceBounds,
        scale: n.meta.scale,
        canvasOffset: n.meta.canvasOffset,
        anchor: n.meta.anchor,
      })),
    },
  }
}

/**
 * 根据导出格式生成预览 URL 或元素配置。
 * 支持传入归一化选项：精灵图格式且启用归一化时，按模式（统一画布/基准线缩放）归一化所有帧再合成。
 */
export async function generateExportPreview(
  format: 'video' | 'gif' | 'zip' | 'sprite' | 'sprite-zip' | 'sprite-json',
  frames: { url: string }[],
  opts: { w: number; h: number; cols: number; compression: 'none' | 'low' | 'medium' | 'high'; delay: number; sharpen?: number },
  normalizeOpts?: import('./spriteBounds').AnyNormalizeOptions
): Promise<{ type: string; url: string; info?: string }> {
  const sharpen = opts.sharpen ?? 0
  // GIF 导出：不预压缩为 JPEG，保持 PNG 输入让 gif.js 自己量化颜色
  const preparedForGif = format === 'gif' ? await prepareExportFrames(frames, opts.w, opts.h, 'none') : null
  if (format === 'gif') {
    const { url, size } = await framesToGif(preparedForGif!.frames, opts.delay, opts.compression)
    return { type: 'gif', url, info: `原始 ${formatBytes(preparedForGif!.origSize)} → 导出 ${formatBytes(size)}` }
  }
  // ZIP 无压缩：直接使用原始帧 URL，避免 canvas 重编码改变体积
  if (format === 'zip' && opts.compression === 'none') {
    let totalSize = 0
    const c = document.createElement('canvas')
    const thumbW = 120
    const thumbH = Math.round(opts.h * (thumbW / opts.w))
    const cols = opts.cols || 4
    const rows = Math.ceil(frames.length / cols)
    c.width = cols * thumbW
    c.height = rows * thumbH
    const ctx = c.getContext('2d')!
    for (let i = 0; i < frames.length; i++) {
      const img = await loadImage(frames[i].url)
      ctx.drawImage(img, (i % cols) * thumbW, Math.floor(i / cols) * thumbH, thumbW, thumbH)
      totalSize += dataUrlToBlob(frames[i].url).size
    }
    const url = c.toDataURL('image/png')
    return { type: 'image', url, info: `${frames.length} 帧, ${formatBytes(totalSize)}` }
  }
  // 其余格式按压缩等级处理帧（含锐化），输出均为 PNG
  const prepared = await prepareExportFrames(frames, opts.w, opts.h, opts.compression, sharpen)
  if (format === 'video') {
    const url = await framesToVideo(prepared.frames, opts.delay)
    return { type: 'video', url, info: `原始 ${formatBytes(prepared.origSize)} → 导出 ${formatBytes(prepared.newSize)}` }
  }
  if (format === 'sprite' || format === 'sprite-zip' || format === 'sprite-json') {
    // 精灵图 / 精灵图 ZIP / 精灵图 JSON：均使用相同 PNG 预览
    let sheetFrames = prepared.frames
    if (normalizeOpts) {
      // 启用归一化时：按模式归一化所有帧，再合成精灵图
      const result = await applyNormalization(prepared.frames, normalizeOpts)
      sheetFrames = result.sheetFrames
    }
    const sheet = await generateSpriteSheet(sheetFrames, { cols: opts.cols })
    return { type: 'image', url: sheet.url, info: `${sheetFrames.length} 帧${normalizeOpts ? '（已归一化）' : ''}, ${formatBytes(dataUrlToBlob(sheet.url).size)}` }
  }
  // zip 格式预览：拼接所有帧的小图与总大小
  let totalSize = 0
  const c = document.createElement('canvas')
  const thumbW = 120
  const thumbH = Math.round((prepared.frames[0]?.height || opts.h) * (thumbW / (prepared.frames[0]?.width || opts.w)))
  const cols = opts.cols || 4
  const rows = Math.ceil(prepared.frames.length / cols)
  c.width = cols * thumbW
  c.height = rows * thumbH
  const ctx = c.getContext('2d')!
  for (let i = 0; i < prepared.frames.length; i++) {
    const img = await loadImage(prepared.frames[i].url)
    ctx.drawImage(img, (i % cols) * thumbW, Math.floor(i / cols) * thumbH, thumbW, thumbH)
    totalSize += dataUrlToBlob(prepared.frames[i].url).size
  }
  const url = c.toDataURL('image/png')
  return { type: 'image', url, info: `${prepared.frames.length} 帧, ${formatBytes(totalSize)}` }
}

/**
 * 下载导出结果：根据格式触发下载或保存 ZIP。
 * 支持传入归一化选项：精灵图格式且启用归一化时，先归一化所有帧，再合成精灵图并生成增强 JSON 元数据。
 */
export async function downloadExport(
  format: 'video' | 'gif' | 'zip' | 'sprite' | 'sprite-zip' | 'sprite-json',
  frames: { url: string }[],
  opts: { w: number; h: number; cols: number; compression: 'none' | 'low' | 'medium' | 'high'; delay: number; sharpen?: number },
  name: string,
  normalizeOpts?: import('./spriteBounds').AnyNormalizeOptions
) {
  const sharpen = opts.sharpen ?? 0
  // GIF 导出：不预压缩为 JPEG，保持 PNG 输入让 gif.js 量化颜色
  const preparedForGif = format === 'gif' ? await prepareExportFrames(frames, opts.w, opts.h, 'none') : null
  if (format === 'gif') {
    const { url } = await framesToGif(preparedForGif!.frames, opts.delay, opts.compression)
    const a = document.createElement('a')
    a.href = url
    a.download = name + '.gif'
    a.click()
    return
  }
  // ZIP 无压缩：直接打包原始帧，避免 canvas 重编码
  if (format === 'zip' && opts.compression === 'none') {
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()
    frames.forEach((f, i) => {
      const blob = dataUrlToBlob(f.url)
      zip.file(name + '_' + String(i).padStart(4, '0') + '.png', blob)
    })
    const blob = await zip.generateAsync({ type: 'blob' })
    saveAs(blob, name + '.zip')
    return
  }
  const prepared = await prepareExportFrames(frames, opts.w, opts.h, opts.compression, sharpen)
  if (format === 'video') {
    const url = await framesToVideo(prepared.frames, opts.delay)
    const a = document.createElement('a')
    a.href = url
    a.download = name + '.webm'
    a.click()
    return
  }
  if (format === 'sprite' || format === 'sprite-zip' || format === 'sprite-json') {
    let sheetFrames = prepared.frames
    // 归一化元数据（用于增强 JSON）
    let normalizeMeta: { mode: string; options: Record<string, unknown>; referenceHeight?: number; frameMetas?: Array<{ sourceBounds: any; scale: number; canvasOffset: any; anchor: any }> } | undefined
    // 启用归一化时：按模式归一化所有帧，再合成精灵图，并收集每帧元数据
    if (normalizeOpts) {
      const result = await applyNormalization(prepared.frames, normalizeOpts)
      sheetFrames = result.sheetFrames
      normalizeMeta = result.meta
    }
    const sheet = await generateSpriteSheet(sheetFrames, { cols: opts.cols })
    const json = generateSpriteJson(name, sheetFrames, { cols: opts.cols, delay: opts.delay }, normalizeMeta)
    // 仅下载 JSON 元数据
    if (format === 'sprite-json') {
      const blob = new Blob([json], { type: 'application/json' })
      saveAs(blob, name + '_sprite.json')
      return
    }
    // 下载 PNG 精灵图
    if (format === 'sprite') {
      const a = document.createElement('a')
      a.href = sheet.url
      a.download = name + '_sprite.png'
      a.click()
      return
    }
    // 打包 PNG + JSON 为 ZIP
    const JSZip = (await import('jszip')).default
    const zip = new JSZip()
    zip.file(name + '_sprite.png', dataUrlToBlob(sheet.url))
    zip.file(name + '_sprite.json', json)
    const blob = await zip.generateAsync({ type: 'blob' })
    saveAs(blob, name + '_sprite.zip')
    return
  }
  // zip 格式：使用 JSZip 打包所有帧，扩展名固定为 PNG
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  prepared.frames.forEach((f, i) => {
    const blob = dataUrlToBlob(f.url)
    zip.file(name + '_' + String(i).padStart(4, '0') + '.png', blob)
  })
  const blob = await zip.generateAsync({ type: 'blob' })
  saveAs(blob, name + '.zip')
}

/**
 * 通过创建临时 <a> 元素触发文件下载。
 */
export function downloadUrl(url: string, name: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
}
