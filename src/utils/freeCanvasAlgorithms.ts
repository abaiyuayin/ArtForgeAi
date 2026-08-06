// 自由画布共享算法（纯函数，无状态依赖）
// 三个自由画布组件（FreeCanvasEditor / SpriteEditorModal / FrameEditor opencv 模式）共用
// 提取目的：保证三处行为一致，避免算法各自维护导致 bug
// 所有函数均为纯函数：输入相同 → 输出相同，不依赖外部状态

// 选区合并模式：替换 / 增加 / 减少
export type MergeMode = 'replace' | 'add' | 'subtract'

// 膨胀核大小（5x5）
export const DILATE_KERNEL_SIZE = 5

/**
 * 4 连通 floodFill（魔棒 / 快速选择）
 * 按颜色相似性扩展选区，容差范围内相连的像素被选中
 *
 * @param src 源图像 ImageData
 * @param cx 种子点 x（画布像素坐标）
 * @param cy 种子点 y
 * @param tolerance 容差 0-100
 * @param dilate 是否膨胀选区（5x5 核）
 * @returns 选区 mask（Uint8Array，255=选中，0=未选中），长度 = w*h
 */
export function floodFillSelect(
  src: ImageData,
  cx: number,
  cy: number,
  tolerance: number,
  dilate: boolean,
): Uint8Array | null {
  const w = src.width, h = src.height
  if (cx < 0 || cx >= w || cy < 0 || cy >= h) return null
  const data = src.data
  const out = new Uint8Array(w * h)
  const seedIdx = (cy * w + cx) * 4
  const sr = data[seedIdx], sg = data[seedIdx + 1], sb = data[seedIdx + 2], sa = data[seedIdx + 3]
  // 容差 0-100 映射到 0-255
  const tolScaled = tolerance * 2.55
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

/**
 * 膨胀掩码（5x5 膨胀，纯 JS 实现）
 *
 * @param mask 输入 mask（Uint8Array，长度 w*h）
 * @param w 宽度
 * @param h 高度
 * @param kernelSize 核大小（奇数）
 * @returns 膨胀后的新 mask
 */
export function dilateMask(mask: Uint8Array, w: number, h: number, kernelSize: number): Uint8Array {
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
 * 对象选择：4 连通 BFS 选中所有不透明连通像素
 * 按 alpha 连通性选取，不受颜色影响（PS 对象选择工具）
 *
 * @param src 源图像 ImageData
 * @param cx 种子点 x
 * @param cy 种子点 y
 * @returns 选区 mask
 */
export function grabCutSelect(src: ImageData, cx: number, cy: number): Uint8Array | null {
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

/**
 * 合并新选区到旧 mask（就地修改）
 *
 * @param mask 旧 mask（ImageData 格式，RGBA 4 通道，仅用 R 通道）
 * @param newMask 新选区（Uint8Array，长度 w*h）
 * @param mode 合并模式：replace / add / subtract
 */
export function mergeSelection(mask: ImageData, newMask: Uint8Array, mode: MergeMode): void {
  const data = mask.data
  const len = mask.width * mask.height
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

/**
 * 在 mask 上盖圆（自由选取工具用，就地修改 mask）
 *
 * @param mask ImageData 格式的 mask
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 * @param value 填充值（255 或 0）
 */
export function stampCircle(mask: ImageData, cx: number, cy: number, radius: number, value: number): void {
  const data = mask.data
  const w = mask.width, h = mask.height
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

/**
 * 在 mask 上画线（自由选取工具用，就地修改 mask）
 */
export function stampLine(mask: ImageData, x0: number, y0: number, x1: number, y1: number, radius: number, value: number): void {
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    stampCircle(mask, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, value)
  }
}

/**
 * 橡皮擦：擦除圆形区域 alpha（返回新的 ImageData，不修改原图）
 *
 * @param base 基底 ImageData
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 * @returns 擦除后的新 ImageData
 */
export function eraseStamp(base: ImageData, cx: number, cy: number, radius: number): ImageData {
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
  return newBase
}

/**
 * 橡皮擦画线（返回新的 ImageData）
 */
export function eraseLine(base: ImageData, x0: number, y0: number, x1: number, y1: number, radius: number): ImageData {
  let current = base
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    current = eraseStamp(current, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius)
  }
  return current
}

/**
 * 画笔：在画布上绘制颜色（返回新的 ImageData）
 *
 * @param base 基底 ImageData
 * @param cx 圆心 x
 * @param cy 圆心 y
 * @param radius 半径
 * @param color 颜色（#rrggbb 格式）
 * @returns 绘制后的新 ImageData
 */
export function paintStamp(base: ImageData, cx: number, cy: number, radius: number, color: string): ImageData {
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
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
        data[idx] = r
        data[idx + 1] = g
        data[idx + 2] = b
        data[idx + 3] = 255
      }
    }
  }
  return newBase
}

/**
 * 画笔画线（返回新的 ImageData）
 */
export function paintLine(base: ImageData, x0: number, y0: number, x1: number, y1: number, radius: number, color: string): ImageData {
  let current = base
  const dist = Math.hypot(x1 - x0, y1 - y0)
  const steps = Math.max(1, Math.ceil(dist))
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    current = paintStamp(current, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, color)
  }
  return current
}

/**
 * 删除选区内容：把 mask 选中区域的 alpha 设为 0（返回新的 ImageData）
 *
 * @param base 基底 ImageData
 * @param mask 选区 mask（ImageData 格式，R 通道 255=选中）
 * @returns 删除后的新 ImageData
 */
export function deleteSelectionPixels(base: ImageData, mask: ImageData): ImageData {
  const newBase = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height)
  const data = newBase.data
  const maskData = mask.data
  const len = newBase.width * newBase.height
  for (let i = 0; i < len; i++) {
    if (maskData[i * 4] === 255) data[i * 4 + 3] = 0
  }
  return newBase
}
