// 图片增强工具：锐化、增强清晰度
// 纯前端实现，使用 Canvas 2D API + 卷积运算
// 不引入外部库，符合项目"不引入新库"的规范

/**
 * 卷积核锐化
 * 对图像应用 3x3 卷积矩阵，增强边缘细节
 *
 * @param imageData 原始 ImageData
 * @param amount 锐化强度 0-100（控制卷积核中心权重）
 * @returns 锐化后的新 ImageData
 */
export function sharpenConvolution(imageData: ImageData, amount: number): ImageData {
  const { width: w, height: h, data: src } = imageData
  const dst = new Uint8ClampedArray(src.length)

  // amount: 0-100 映射到中心权重 5-15
  // amount=0 时不锐化（直接返回原图副本）
  if (amount <= 0) {
    return new ImageData(new Uint8ClampedArray(src), w, h)
  }

  // 周围 4 个邻居权重（上下左右）：保持 -1
  // 4 个对角权重：0
  // 实际采用：中心 = 1 + 4*k, 邻居 = -k，其中 k = amount/100 * 2 + 1
  const k = 1 + (amount / 100) * 2  // k: 1-3
  const centerWeight = 1 + 4 * k
  const neighborWeight = -k

  const kernel = [
    0, neighborWeight, 0,
    neighborWeight, centerWeight, neighborWeight,
    0, neighborWeight, 0,
  ]

  // 卷积运算
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dstIdx = (y * w + x) * 4
      // 边缘像素直接复制（不卷积，避免越界）
      if (x === 0 || x === w - 1 || y === 0 || y === h - 1) {
        dst[dstIdx] = src[dstIdx]
        dst[dstIdx + 1] = src[dstIdx + 1]
        dst[dstIdx + 2] = src[dstIdx + 2]
        dst[dstIdx + 3] = src[dstIdx + 3]
        continue
      }
      // 3x3 卷积
      let r = 0, g = 0, b = 0
      let ki = 0
      for (let ky = -1; ky <= 1; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          const srcIdx = ((y + ky) * w + (x + kx)) * 4
          const weight = kernel[ki++]
          r += src[srcIdx] * weight
          g += src[srcIdx + 1] * weight
          b += src[srcIdx + 2] * weight
        }
      }
      // alpha 直接保留
      dst[dstIdx] = r
      dst[dstIdx + 1] = g
      dst[dstIdx + 2] = b
      dst[dstIdx + 3] = src[dstIdx + 3]
    }
  }
  return new ImageData(dst, w, h)
}

/**
 * 高斯模糊（一维分离卷积，性能优于二维卷积）
 * 用于 Unsharp Mask 算法
 *
 * @param imageData 原始 ImageData
 * @param radius 模糊半径（像素）
 * @returns 模糊后的 ImageData
 */
export function gaussianBlur(imageData: ImageData, radius: number): ImageData {
  if (radius <= 0) return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height)
  const { width: w, height: h, data: src } = imageData
  // 生成高斯核（一维）
  const sigma = radius / 2
  const kernelSize = Math.max(1, Math.floor(radius * 2)) * 2 + 1
  const kernel = new Float32Array(kernelSize)
  const half = Math.floor(kernelSize / 2)
  let sum = 0
  for (let i = 0; i < kernelSize; i++) {
    const x = i - half
    kernel[i] = Math.exp(-(x * x) / (2 * sigma * sigma))
    sum += kernel[i]
  }
  // 归一化
  for (let i = 0; i < kernelSize; i++) kernel[i] /= sum

  // 水平方向模糊
  const tmp = new Uint8ClampedArray(src.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let k = -half; k <= half; k++) {
        // 镜像边缘
        const sx = Math.min(w - 1, Math.max(0, x + k))
        const idx = (y * w + sx) * 4
        const weight = kernel[k + half]
        r += src[idx] * weight
        g += src[idx + 1] * weight
        b += src[idx + 2] * weight
        a += src[idx + 3] * weight
      }
      const di = (y * w + x) * 4
      tmp[di] = r
      tmp[di + 1] = g
      tmp[di + 2] = b
      tmp[di + 3] = a
    }
  }
  // 垂直方向模糊
  const dst = new Uint8ClampedArray(src.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let k = -half; k <= half; k++) {
        const sy = Math.min(h - 1, Math.max(0, y + k))
        const idx = (sy * w + x) * 4
        const weight = kernel[k + half]
        r += tmp[idx] * weight
        g += tmp[idx + 1] * weight
        b += tmp[idx + 2] * weight
        a += tmp[idx + 3] * weight
      }
      const di = (y * w + x) * 4
      dst[di] = r
      dst[di + 1] = g
      dst[di + 2] = b
      dst[di + 3] = a
    }
  }
  return new ImageData(dst, w, h)
}

/**
 * Unsharp Mask（USM）锐化
 * PS 风格的锐化算法，效果比纯卷积核更自然
 *
 * 算法：
 *   1. 对原图做高斯模糊得到 blur
 *   2. mask = original - blur（高频细节）
 *   3. result = original + amount * mask（增强细节）
 *
 * @param imageData 原始 ImageData
 * @param radius 模糊半径（控制锐化影响的边缘宽度），1-10
 * @param amount 锐化强度 0-100（控制细节增强倍数，0.5-3.0）
 * @returns 锐化后的 ImageData
 */
export function unsharpMask(imageData: ImageData, radius: number, amount: number): ImageData {
  if (amount <= 0 || radius <= 0) {
    return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height)
  }
  const { width: w, height: h, data: src } = imageData
  // 1. 高斯模糊
  const blurred = gaussianBlur(imageData, radius)
  // 2-3. result = src + amount * (src - blur)
  // amount: 0-100 映射到 0.5-3.0
  const k = 0.5 + (amount / 100) * 2.5
  const dst = new Uint8ClampedArray(src.length)
  for (let i = 0; i < src.length; i += 4) {
    dst[i] = src[i] + k * (src[i] - blurred.data[i])
    dst[i + 1] = src[i + 1] + k * (src[i + 1] - blurred.data[i + 1])
    dst[i + 2] = src[i + 2] + k * (src[i + 2] - blurred.data[i + 2])
    dst[i + 3] = src[i + 3]  // alpha 不变
  }
  return new ImageData(dst, w, h)
}

/**
 * 应用锐化到 data URL
 * 便捷封装：从 data URL 加载 → 锐化 → 返回新 data URL
 *
 * @param dataUrl 原图 data URL
 * @param mode 锐化模式：'convolution' | 'usm'
 * @param amount 锐化强度 0-100
 * @param radius USM 模式的模糊半径 1-10（仅 usm 模式用）
 * @returns 锐化后的 data URL
 */
export async function applySharpen(
  dataUrl: string,
  mode: 'convolution' | 'usm',
  amount: number,
  radius: number = 2,
): Promise<string> {
  // 加载图片
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = dataUrl
  })
  // 绘制到 canvas
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  // 应用锐化
  let result: ImageData
  if (mode === 'usm') {
    result = unsharpMask(imageData, radius, amount)
  } else {
    result = sharpenConvolution(imageData, amount)
  }
  ctx.putImageData(result, 0, 0)
  return canvas.toDataURL('image/png')
}
