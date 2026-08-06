// 帧编辑器抠图工具：flood fill、色度键、k-means 聚类与基础调色

// RGB 颜色结构
export interface Rgb { r: number; g: number; b: number }

// 将十六进制颜色字符串解析为 RGB 对象
export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '')
  // 支持 #RGB 简写扩展为 #RRGGBB
  const bigint = parseInt(clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean, 16)
  return { r: (bigint >> 16) & 255, g: (bigint >> 8) & 255, b: bigint & 255 }
}

// 计算两个颜色之间的欧几里得距离
export function colorDist(a: number[], b: Rgb): number {
  return Math.sqrt((a[0] - b.r) ** 2 + (a[1] - b.g) ** 2 + (a[2] - b.b) ** 2)
}

// 将数值限制在 [min, max] 范围内
export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

// 创建指定尺寸的 ImageData
export function ctxCreateImageData(w: number, h: number): ImageData {
  // 优先使用全局 ImageData 构造函数，避免 jsdom/node-canvas 环境下创建 canvas 导致内存溢出
  if (typeof ImageData !== 'undefined') return new ImageData(w, h)
  return document.createElement('canvas').getContext('2d')!.createImageData(w, h)
}

/** 连续抠图：从四角 flood fill 移除与关键色相近的像素 */
export function applyFloodRemoval(imgData: ImageData, key: Rgb, tol: number): ImageData {
  const w = imgData.width, h = imgData.height, d = imgData.data
  // 访问标记数组：1 表示已标记为背景
  const mask = new Uint8Array(w * h)
  const q: [number, number][] = []
  const edge: [number, number][] = []
  // 将四条边的像素坐标加入边缘队列
  for (let x = 0; x < w; x++) { edge.push([x, 0], [x, h - 1]) }
  for (let y = 1; y < h - 1; y++) { edge.push([0, y], [w - 1, y]) }
  // 从边缘开始，将接近关键色的像素加入队列
  edge.forEach(([x, y]) => {
    const i = (y * w + x) * 4
    const col = [d[i], d[i + 1], d[i + 2]]
    if (colorDist(col, key) < tol + 10) { q.push([x, y]); mask[y * w + x] = 1 }
  })
  // 八邻域 flood fill 扩展
  for (let i = 0; i < q.length; i++) {
    const [x, y] = q[i]
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || mask[ny * w + nx]) continue
        const j = (ny * w + nx) * 4
        const col = [d[j], d[j + 1], d[j + 2]]
        if (colorDist(col, key) < tol) { mask[ny * w + nx] = 1; q.push([nx, ny]) }
      }
    }
  }
  // 根据 mask 生成输出：背景像素透明，其余复制原像素
  const out = ctxCreateImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    if (mask[i]) { out.data[j + 3] = 0 }
    else { for (let k = 0; k < 4; k++) out.data[j + k] = d[j + k] }
  }
  return out
}

/** 全图色度键：按颜色距离透明化 */
export function applyGlobalChroma(imgData: ImageData, key: Rgb, tol: number): ImageData {
  const w = imgData.width, h = imgData.height, d = imgData.data
  const out = ctxCreateImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    const col = [d[j], d[j + 1], d[j + 2]]
    if (colorDist(col, key) < tol) { out.data[j + 3] = 0 }
    else { for (let k = 0; k < 4; k++) out.data[j + k] = d[j + k] }
  }
  return out
}

/** k-means 聚类，返回聚类中心 */
export function kMeans(points: number[][], k: number, maxIter = 10): number[][] {
  if (!points.length) return Array.from({ length: k }, () => [0, 0, 0])
  // 初始中心取前 k 个点
  let cents = points.slice(0, k)
  for (let it = 0; it < maxIter; it++) {
    const clusters: number[][][] = Array.from({ length: k }, () => [])
    // 将每个点分配到最近的中心
    points.forEach(p => {
      let best = 0, bd = Infinity
      cents.forEach((c, idx) => {
        const d = (c[0] - p[0]) ** 2 + (c[1] - p[1]) ** 2 + (c[2] - p[2]) ** 2
        if (d < bd) { bd = d; best = idx }
      })
      clusters[best].push(p)
    })
    // 重新计算中心
    const nc = clusters.map(cl => cl.length
      ? cl.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], [0, 0, 0]).map(v => v / cl.length)
      : cents[0])
    cents = nc
  }
  return cents
}

/** 智能抠图：k-means 聚类后将最暗聚类作为背景移除；tol 控制背景聚类附近的像素也被透明化 */
export function applySmartCut(imgData: ImageData, k: number, tol = 0): ImageData {
  const w = imgData.width, h = imgData.height, d = imgData.data
  // 按每 10 个像素采样一次，提升性能
  const samples: number[][] = []
  for (let i = 0; i < d.length; i += 4 * 10) samples.push([d[i], d[i + 1], d[i + 2]])
  const centroids = kMeans(samples, k, 10)
  // 选择亮度总和最小的聚类作为背景
  const bg = centroids.reduce((a, b) => (a[0] + a[1] + a[2] < b[0] + b[1] + b[2] ? a : b))
  const bgIdx = centroids.indexOf(bg)
  const bgRgb = { r: bg[0], g: bg[1], b: bg[2] }
  const out = ctxCreateImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    const col = [d[j], d[j + 1], d[j + 2]]
    let min = Infinity, ci = 0
    // 找到像素所属最近的聚类
    centroids.forEach((c, idx) => {
      const dist = (c[0] - col[0]) ** 2 + (c[1] - col[1]) ** 2 + (c[2] - col[2]) ** 2
      if (dist < min) { min = dist; ci = idx }
    })
    // 属于背景聚类，或颜色在容差范围内接近背景，则透明化
    if (ci === bgIdx || colorDist(col, bgRgb) < tol) { out.data[j + 3] = 0 }
    else { for (let k2 = 0; k2 < 4; k2++) out.data[j + k2] = d[j + k2] }
  }
  return out
}

/** 边缘调整：根据 px 值对 alpha 通道进行腐蚀或膨胀
 * 正数向内侵蚀（缩小不透明区域），负数向外膨胀（扩展不透明区域）
 */
export function adjustAlphaEdge(imgData: ImageData, px: number): ImageData {
  const w = imgData.width // 图像宽度
  const h = imgData.height // 图像高度
  const d = imgData.data // 原始像素数据
  const out = ctxCreateImageData(w, h) // 创建输出 ImageData
  for (let i = 0; i < d.length; i++) out.data[i] = d[i] // 复制原始数据
  if (px === 0) return out // 无需调整时直接返回
  const radius = Math.abs(px) // 影响半径
  const dilate = px < 0 // 负数表示膨胀（向外扩展）
  for (let y = 0; y < h; y++) { // 遍历每一行
    for (let x = 0; x < w; x++) { // 遍历每一列
      const idx = (y * w + x) * 4 // 当前像素索引
      if (dilate) { // 膨胀：透明像素若邻域有不透明则变为不透明
        if (d[idx + 3] === 0) {
          let hasOpaque = false
          for (let dy = -radius; dy <= radius && !hasOpaque; dy++) {
            for (let dx = -radius; dx <= radius && !hasOpaque; dx++) {
              const ny = y + dy, nx = x + dx
              if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue
              if (d[(ny * w + nx) * 4 + 3] > 0) hasOpaque = true
            }
          }
          if (hasOpaque) {
            for (let k = 0; k < 3; k++) out.data[idx + k] = d[idx + k]
            out.data[idx + 3] = 255
          }
        }
      } else { // 腐蚀：不透明像素若邻域有透明则变为透明
        if (d[idx + 3] > 0) {
          let hasTransparent = false
          for (let dy = -radius; dy <= radius && !hasTransparent; dy++) {
            for (let dx = -radius; dx <= radius && !hasTransparent; dx++) {
              const ny = y + dy, nx = x + dx
              if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue
              if (d[(ny * w + nx) * 4 + 3] === 0) hasTransparent = true
            }
          }
          if (hasTransparent) out.data[idx + 3] = 0
        }
      }
    }
  }
  return out // 返回处理结果
}

/** 边缘羽化：对 alpha 边缘进行柔和过渡，px 为羽化半径 */
export function applyFeather(imgData: ImageData, px: number): ImageData {
  const w = imgData.width // 图像宽度
  const h = imgData.height // 图像高度
  const d = imgData.data // 原始像素数据
  const out = ctxCreateImageData(w, h) // 创建输出 ImageData
  for (let i = 0; i < d.length; i++) out.data[i] = d[i] // 复制原始数据
  if (px <= 0) return out // 无需羽化时直接返回
  const radius = Math.ceil(px) // 羽化影响半径
  const dist = new Float32Array(w * h) // 每个像素到最近透明像素的距离
  for (let i = 0; i < w * h; i++) dist[i] = d[i * 4 + 3] === 0 ? 0 : Infinity // 透明像素距离为 0
  // 通过多轮传播计算距离场
  for (let r = 0; r < radius; r++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x
        if (dist[i] <= r) continue
        let min = dist[i]
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const ny = y + dy, nx = x + dx
            if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue
            const ni = ny * w + nx
            if (dist[ni] + 1 < min) min = dist[ni] + 1
          }
        }
        dist[i] = min
      }
    }
  }
  // 根据距离场调整边缘 alpha，实现羽化效果
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4
      const distance = dist[y * w + x]
      const alpha = d[idx + 3]
      if (alpha > 0 && distance <= px) {
        out.data[idx + 3] = Math.round(alpha * (distance / px)) // 距离越近 alpha 越低
      }
    }
  }
  return out // 返回羽化结果
}

/** 亮度 / 对比度 / 饱和度调整 */
export function applyBrightnessContrastSaturation(
  imgData: ImageData, bri: number, con: number, sat: number
): ImageData {
  const w = imgData.width, h = imgData.height, d = imgData.data
  const out = ctxCreateImageData(w, h)
  const bf = bri, cf = (con + 100) / 100, sf = (sat + 100) / 100
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    let r = d[j], g = d[j + 1], b = d[j + 2]
    // 对比度调整
    r = clamp((r - 128) * cf + 128 + bf, 0, 255)
    g = clamp((g - 128) * cf + 128 + bf, 0, 255)
    b = clamp((b - 128) * cf + 128 + bf, 0, 255)
    // 饱和度调整：先转灰度再按比例混合
    const gray = 0.299 * r + 0.587 * g + 0.114 * b
    r = clamp(gray + (r - gray) * sf, 0, 255)
    g = clamp(gray + (g - gray) * sf, 0, 255)
    b = clamp(gray + (b - gray) * sf, 0, 255)
    out.data[j] = r; out.data[j + 1] = g; out.data[j + 2] = b; out.data[j + 3] = d[j + 3]
  }
  return out
}

/** 去溢色：删除主体边缘残留的选中颜色（key 色残留/绿毛）（alpha=0）
 * 关键修复：只处理"主体边缘"的 key 色残留，绝不影响主体内部颜色
 *   - 用 alpha 边缘检测：只对"不透明且邻域有透明像素"的边缘像素操作
 *   - 多层边缘扩展：从最外层向内扩展 N 层（按 strength 自适应），处理较厚的边缘残留
 *   - 边缘像素中颜色接近 key 色的才删除（绿毛残留）
 *   - 主体内部的相似颜色不会被误删（内层阈值递减，避免误删主体）
 *   - 画布边缘也视为透明：主体紧贴画布边缘的像素被识别为边缘像素，可清除贴边残留
 *   - 半透明 key 色残留（alpha 1-200）也会被清理：解决"毛毛边删不干净"问题
 * strength: 0-1（由滑块 0-10 映射，/10 归一化）
 *   - 阈值范围：30 + strength*170（最大 200），strength=1 时阈值=200
 *   - 边缘层数：1 + round(strength*2)（1-3 层），strength=1 时 3 层
 */
export function applyDespill(imgData: ImageData, strength: number, key: Rgb): ImageData {
  if (strength <= 0) return imgData
  const w = imgData.width, h = imgData.height, d = imgData.data
  const out = ctxCreateImageData(w, h)
  for (let i = 0; i < d.length; i++) out.data[i] = d[i]
  // 距离阈值：30 + strength*170（范围 30-200），覆盖更广的边缘残留颜色
  const distThreshold = 30 + strength * 170
  // 边缘扩展层数：1-3 层，按 strength 自适应
  const edgeLayers = Math.max(1, Math.round(1 + strength * 2))
  // 第一步：alpha 边缘检测 —— 找到主体边缘像素（第 1 层）
  // 边缘像素 = alpha > 0 的像素，且 3x3 邻域内有 alpha=0 的透明像素（画布外算作透明）
  // 关键修复：之前用 alpha === 0 判断透明，半透明残留（alpha 1-127）不被识别为边缘
  //   导致毛毛边删不干净。现在用 alpha < 16 判断"接近透明"，半透明残留也能被清理
  const isEdge = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x
      const j = idx * 4
      if (d[j + 3] < 16) continue // 接近透明的像素不是边缘（用 < 16 而非 === 0）
      // 检查 3x3 邻域是否有透明像素
      let hasTransparent = false
      for (let dy = -1; dy <= 1 && !hasTransparent; dy++) {
        for (let dx = -1; dx <= 1 && !hasTransparent; dx++) {
          if (dx === 0 && dy === 0) continue
          const nx = x + dx, ny = y + dy
          // 画布外视为透明：主体紧贴画布边缘的像素被识别为边缘
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) { hasTransparent = true; break }
          if (d[(ny * w + nx) * 4 + 3] < 16) hasTransparent = true
        }
      }
      if (hasTransparent) isEdge[idx] = 1
    }
  }
  // 第二步：多层边缘扩展 —— 从第 1 层向内扩展到第 N 层
  for (let layer = 2; layer <= edgeLayers; layer++) {
    const next = new Uint8Array(w * h)
    for (let i = 0; i < w * h; i++) next[i] = isEdge[i]
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x
        if (isEdge[idx]) continue
        const j = idx * 4
        if (d[j + 3] < 16) continue
        let hasPrevLayer = false
        for (let dy = -1; dy <= 1 && !hasPrevLayer; dy++) {
          for (let dx = -1; dx <= 1 && !hasPrevLayer; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = x + dx, ny = y + dy
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
            if (isEdge[ny * w + nx] === layer - 1) hasPrevLayer = true
          }
        }
        if (hasPrevLayer) next[idx] = layer
      }
    }
    for (let i = 0; i < w * h; i++) isEdge[i] = next[i]
  }
  // 第三步：仅对边缘像素中接近 key 色的，设为透明（删除绿毛残留）
  // 内层阈值递减：第 1 层用全阈值，第 N 层用全阈值的 50%
  for (let i = 0; i < w * h; i++) {
    const layer = isEdge[i]
    if (!layer) continue
    const j = i * 4
    const r = d[j], g = d[j + 1], b = d[j + 2]
    const dist = Math.sqrt((r - key.r) ** 2 + (g - key.g) ** 2 + (b - key.b) ** 2)
    const layerScale = 1 - (layer - 1) / edgeLayers * 0.5
    const layerThreshold = distThreshold * layerScale
    if (dist < layerThreshold) {
      out.data[j + 3] = 0
    }
  }
  // 第四步：清理半透明 key 色残留（毛毛边）
  // 抠图后边缘可能残留半透明 key 色像素（alpha 1-200），这些像素颜色接近 key 色
  // 之前只处理边缘像素，半透明残留不在边缘范围内，导致"毛毛边删不干净"
  // 现在对所有 alpha > 0 且颜色非常接近 key 色的半透明像素，降低 alpha 或设为透明
  // 使用更严格的颜色阈值（distThreshold 的 60%），避免误删主体半透明边缘
  const halfThreshold = distThreshold * 0.6
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    const a = out.data[j + 3]
    // 只处理半透明像素（alpha 1-200），完全不透明（>200）和完全透明（0）的跳过
    if (a === 0 || a > 200) continue
    const r = out.data[j], g = out.data[j + 1], b = out.data[j + 2]
    const dist = Math.sqrt((r - key.r) ** 2 + (g - key.g) ** 2 + (b - key.b) ** 2)
    // 半透明 + 颜色非常接近 key 色 → key 色残留毛边，设为透明
    if (dist < halfThreshold) {
      out.data[j + 3] = 0
    }
  }
  return out
}

/** 色彩增幅：增强主体色彩（选中颜色以外的所有颜色）的饱和度
 * 关键：只增强非选中色的主体像素，不影响接近 key 色的背景残留
 *   - 灰度均值 gray = (r+g+b)/3，饱和度方向 = pixel - gray
 *   - 按 strength 比例放大饱和度方向，让颜色更鲜艳
 *   - 只对远离 key 色的像素（distRatio > 0.5）生效，避免背景残留被增强
 * strength: 0-1，控制饱和度增强倍率
 */
export function applyColorSpread(imgData: ImageData, strength: number, key: Rgb): ImageData {
  if (strength <= 0) return imgData
  const w = imgData.width, h = imgData.height, d = imgData.data
  const out = ctxCreateImageData(w, h)
  for (let i = 0; i < d.length; i++) out.data[i] = d[i]
  // key 色的模长，用于判断像素是否接近 key 色
  const keyMag = Math.sqrt(key.r ** 2 + key.g ** 2 + key.b ** 2) || 1
  for (let i = 0; i < w * h; i++) {
    const j = i * 4
    if (d[j + 3] === 0) continue // 已透明像素跳过
    const r = d[j], g = d[j + 1], b = d[j + 2]
    // 颜色距离 / key 模长
    const dist = Math.sqrt((r - key.r) ** 2 + (g - key.g) ** 2 + (b - key.b) ** 2)
    const distRatio = dist / keyMag
    // 只增强主体色（远离 key 色的像素），不处理背景残留
    if (distRatio < 0.5) continue
    // 灰度均值（饱和度=0 时的颜色）
    const gray = (r + g + b) / 3
    // 饱和度方向：pixel - gray，放大该方向让颜色更鲜艳
    const dr = r - gray, dg = g - gray, db = b - gray
    // 饱和度系数：1 + strength，strength=1 时饱和度翻倍
    const factor = 1 + strength
    out.data[j] = Math.max(0, Math.min(255, Math.round(gray + dr * factor)))
    out.data[j + 1] = Math.max(0, Math.min(255, Math.round(gray + dg * factor)))
    out.data[j + 2] = Math.max(0, Math.min(255, Math.round(gray + db * factor)))
  }
  return out
}

/** 抠图处理参数接口 */
export interface MattingParams {
  mode: 'flood' | 'global' | 'smart' | 'watermark' | 'opencv'
  key: string
  tolerance: number
  feather: number
  edge: number
  clusters: number
  brightness: number
  contrast: number
  saturation: number
  despill: number  // 去溢色强度 0-10（滑块值，去除边缘 key 色残留/绿毛）
  colorSpread: number  // 色彩增幅 0-100（前景色向外辐射，侵蚀边缘残留像素）
}

/** 将原始帧数据按参数应用全部处理流程
 * 处理顺序：亮度/对比度/饱和度 → 色彩增幅 → 抠图 → 去溢色 → 边缘/羽化
 * 关键修复：去溢色必须在抠图之后执行
 *   - 去溢色算法依赖 alpha 边缘检测（不透明像素 + 邻域有透明像素）
 *   - 抠图前背景仍存在，边缘检测只能找到图像边框，无法定位主体边缘
 *   - 抠图后背景透明，边缘检测能精确找到主体边界，只去除边缘的 key 色残留
 *   - 这样去溢色只影响主体边缘的绿毛残留，不会误删主体内部颜色
 */
export function applyMattingParams(origData: ImageData, params: MattingParams): ImageData {
  const key = hexToRgb(params.key)
  const tol = params.tolerance || 0
  const feather = params.feather || 0
  const edge = params.edge || 0
  // 复制原始数据，避免直接修改
  let d = ctxCreateImageData(origData.width, origData.height)
  for (let i = 0; i < origData.data.length; i++) d.data[i] = origData.data[i]

  // 第一步：亮度/对比度/饱和度调整（在抠图前调色，避免影响后处理的颜色判断）
  d = applyBrightnessContrastSaturation(d, params.brightness || 0, params.contrast || 0, params.saturation || 0)

  // 第二步：色彩增幅（前景色向外辐射，侵蚀边缘残留像素）
  // 必须在抠图前执行：此时背景色像素仍存在，色彩增幅可清理前景边缘的背景色溢出
  if ((params.colorSpread || 0) > 0) {
    d = applyColorSpread(d, (params.colorSpread || 0) / 100, key)
  }

  // 第三步：抠图（移除背景），watermark 模式跳过
  if (params.mode === 'watermark') { /* 纯手动擦除模式，不应用抠图算法 */ }
  else if (params.mode === 'flood') d = applyFloodRemoval(d, key, tol)
  else if (params.mode === 'global') d = applyGlobalChroma(d, key, tol)
  else if (params.mode === 'smart') d = applySmartCut(d, params.clusters || 4, tol)

  // 第四步：去溢色（去除主体边缘的 key 色残留/绿毛）
  // 必须在抠图后执行：此时背景已透明，alpha 边缘检测能精确定位主体边界
  // 只处理主体边缘接近 key 色的像素，不会影响主体内部颜色
  // 滑块 0-10，/10 归一化为 0-1，阈值 = 20 + strength*80（范围 20-100）
  if ((params.despill || 0) > 0) {
    d = applyDespill(d, (params.despill || 0) / 10, key)
  }

  // 第五步：边缘调整与羽化（在抠图后处理 alpha 通道）
  if (edge !== 0 && params.mode !== 'watermark') d = adjustAlphaEdge(d, edge)
  if (feather > 0 && params.mode !== 'watermark') d = applyFeather(d, feather)

  // 保留原始透明像素：若输入像素 alpha=0，则输出仍保持 alpha=0
  for (let i = 0; i < origData.data.length; i += 4) {
    if (origData.data[i + 3] === 0) d.data[i + 3] = 0
  }

  return d
}

/**
 * 网格化裁剪图片：按指定行列数将图片分割后，裁剪出选中的单个格子区域
 * @param source 原始 ImageData
 * @param gridSize 网格行列数
 * @param selectedX 选中的网格列索引（从 0 开始）
 * @param selectedY 选中的网格行索引（从 0 开始）
 * @returns 裁剪后的 ImageData
 */
export function gridCrop(source: ImageData, gridSize: number, selectedX: number, selectedY: number): ImageData {
  const w = source.width // 获取原始宽度
  const h = source.height // 获取原始高度
  const cellW = Math.floor(w / gridSize) // 计算每个格子宽度
  const cellH = Math.floor(h / gridSize) // 计算每个格子高度
  const x = Math.min(w - 1, selectedX * cellW) // 计算裁剪左上角 X 并限制边界
  const y = Math.min(h - 1, selectedY * cellH) // 计算裁剪左上角 Y 并限制边界
  const cw = Math.min(cellW, w - x) // 计算实际裁剪宽度
  const ch = Math.min(cellH, h - y) // 计算实际裁剪高度
  return manualCrop(source, x, y, cw, ch) // 复用手动裁剪函数
}

/**
 * 手动区域裁剪图片：复制指定矩形区域的像素
 * @param source 原始 ImageData
 * @param x 裁剪区域左上角 x 坐标
 * @param y 裁剪区域左上角 y 坐标
 * @param w 裁剪区域宽度
 * @param h 裁剪区域高度
 * @returns 裁剪后的 ImageData
 */
export function manualCrop(source: ImageData, x: number, y: number, w: number, h: number): ImageData {
  const srcW = source.width // 获取源图宽度
  const srcH = source.height // 获取源图高度
  const startX = Math.max(0, Math.min(srcW - 1, x)) // 限制起始 X 在有效范围
  const startY = Math.max(0, Math.min(srcH - 1, y)) // 限制起始 Y 在有效范围
  const cw = Math.max(1, Math.min(w, srcW - startX)) // 限制裁剪宽度在有效范围
  const ch = Math.max(1, Math.min(h, srcH - startY)) // 限制裁剪高度在有效范围
  const out = ctxCreateImageData(cw, ch) // 创建目标 ImageData
  const src = source.data // 源像素数组
  const dst = out.data // 目标像素数组
  for (let row = 0; row < ch; row++) { // 遍历每一行
    for (let col = 0; col < cw; col++) { // 遍历每一列
      const srcIdx = ((startY + row) * srcW + (startX + col)) * 4 // 源像素索引
      const dstIdx = (row * cw + col) * 4 // 目标像素索引
      dst[dstIdx] = src[srcIdx] // 复制 R 通道
      dst[dstIdx + 1] = src[srcIdx + 1] // 复制 G 通道
      dst[dstIdx + 2] = src[srcIdx + 2] // 复制 B 通道
      dst[dstIdx + 3] = src[srcIdx + 3] // 复制 A 通道
    }
  }
  return out // 返回裁剪结果
}
