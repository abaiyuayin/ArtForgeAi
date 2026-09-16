// spriteBounds.ts：精灵图归一化核心算法层
// 提供内容边界检测、trim 裁剪、统一画布归一化、锚点对齐、基准线缩放等能力

// 复用 export.ts 的 loadImage（避免重复实现）
import { loadImage } from './export'

// ============ 数据结构 ============

// 矩形：内容边界或裁剪区域
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

// 单帧 trim 结果：裁剪后的 ImageData + 原图中的边界 + 偏移量
export interface TrimResult {
  data: ImageData       // 裁剪后的图像数据
  bounds: Rect          // 在原图中的位置
  offset: { x: number; y: number }  // 原图原点 → 新图原点的偏移
}

// 归一化缩放模式
export type ScaleMode = 'max' | 'fit' | 'custom'

// 对齐方式
export type AlignMode = 'bottom-center' | 'center' | 'top-center' | 'bottom'

// 归一化选项（统一画布模式）
export interface NormalizeOptions {
  mode?: 'uniform'          // 归一化模式标记，默认 uniform
  canvasW: number           // 统一画布宽
  canvasH: number           // 统一画布高
  scaleMode: ScaleMode      // 缩放基准
  customScale?: number      // scaleMode='custom' 时使用
  align: AlignMode          // 对齐方式
  padding: number           // 画布边距（默认 0）
}

// 基准线缩放选项
export interface BaselineOptions {
  mode: 'baseline'          // 归一化模式标记
  canvasW: number           // 画布宽
  canvasH: number           // 画布高
  targetHeight: number      // 目标内容高度（等比缩放使内容高度等于此值）
  baselineY: number         // 基准线 Y 坐标（脚底对齐到此线）
}

// 归一化选项联合类型
export type AnyNormalizeOptions = NormalizeOptions | BaselineOptions

// 单帧元数据（输出到 JSON）
export interface FrameMeta {
  index: number
  sourceBounds: Rect                 // trim 后的原始内容边界
  scale: number                      // 缩放比例
  canvasOffset: { x: number; y: number }  // 在统一画布中的位置
  anchor: { x: number; y: number }   // 锚点（脚底中心，相对画布）
}

// 归一化后的单帧结果
export interface NormalizedFrame {
  data: ImageData      // 归一化后画布的图像数据
  meta: FrameMeta      // 该帧元数据
}

// ============ 辅助函数 ============

// 创建空白 ImageData
// 优先使用全局 ImageData 构造函数（浏览器环境）；jsdom 环境下回退到 canvas context 创建
function createImageData(w: number, h: number): ImageData {
  if (typeof ImageData !== 'undefined') return new ImageData(w, h)
  return document.createElement('canvas').getContext('2d')!.createImageData(w, h)
}

// 缩放 ImageData 到指定尺寸（返回新的 ImageData）
function scaleImageData(src: ImageData, dstW: number, dstH: number): ImageData {
  const srcCanvas = document.createElement('canvas')
  srcCanvas.width = src.width
  srcCanvas.height = src.height
  srcCanvas.getContext('2d')!.putImageData(src, 0, 0)

  const dstCanvas = document.createElement('canvas')
  dstCanvas.width = dstW
  dstCanvas.height = dstH
  const ctx = dstCanvas.getContext('2d')!
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(srcCanvas, 0, 0, src.width, src.height, 0, 0, dstW, dstH)

  return ctx.getImageData(0, 0, dstW, dstH)
}

// ============ 核心算法 ============

// 扫描 alpha 通道，找到非透明像素的最小包围盒
// O(n) 复杂度：遍历一次像素即可
export function detectContentBounds(imgData: ImageData): Rect | null {
  const { width, height, data } = imgData
  let minX = width, minY = height, maxX = -1, maxY = -1

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3]
      if (alpha > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  // 全透明图返回 null
  if (maxX < 0) return null

  return {
    x: minX,
    y: minY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
  }
}

// 扫描 alpha 通道，找到非透明像素的最小包围盒（严格阈值：alpha >= 16 才算内容）
// 半透明边缘像素（alpha 1-15）视为透明，避免半透明噪点影响 trim 效果
export function detectContentBoundsStrict(imgData: ImageData): Rect | null {
  const { width, height, data } = imgData
  let minX = width, minY = height, maxX = -1, maxY = -1

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3]
      if (alpha >= 16) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  // 全透明图返回 null
  if (maxX < 0) return null

  return {
    x: minX,
    y: minY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
  }
}

// ============ 主体识别（忽略抠图残留噪点） ============
// 抠图时不小心留下的小像素点/小块会污染 raw-alpha 包围盒，导致 trim/切割偏移或留白过大。
// 算法流程：
//   1) 形态学腐蚀预处理（消除 1~2px 宽的细线噪点和孤立点）
//   2) 在腐蚀后的掩码上做 8 连通域分析
//   3) 过滤：面积过小的块 + 密度过低的稀疏块（横纹/散点）
//   4) 用腐蚀后保留的组件标签，在原图上计算合并包围盒
//
// 选项：
//   alphaThreshold    不透明判定阈值（默认 16）
//   erodeRadius       腐蚀半径（默认 1，即 3×3 核；2 可滤更粗的线但会侵蚀角色边缘）
//   minComponentArea  单块最小保留面积（绝对下限，默认 25px）
//   relKeep           单块面积 >= 主体最大块 * relKeep 才保留（默认 0.03）
//   minDensity        组件密度（像素数/包围盒面积）< 此值视为稀疏噪点丢弃（默认 0.08）
export interface MainBodyOptions {
  alphaThreshold?: number
  erodeRadius?: number
  minComponentArea?: number
  relKeep?: number
  minDensity?: number
}

// 形态学腐蚀：对 alpha 掩码做 N×N (N=2r+1) 腐蚀，返回腐蚀后的布尔掩码。
// 只有当核内所有像素都 >= alphaThresh 时，中心点才为 true。
// 效果：细线（1~r px 宽）和孤立点被完全消除；实心区域仅收缩 r px。
function erodeAlphaMask(data: Uint8ClampedArray, w: number, h: number, r: number, alphaThresh: number): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let allSolid = true
      for (let dy = -r; dy <= r && allSolid; dy++) {
        for (let dx = -r; dx <= r && allSolid; dx++) {
          const nx = x + dx, ny = y + dy
          if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
            if (data[(ny * w + nx) * 4 + 3] < alphaThresh) allSolid = false
          }
        }
      }
      if (allSolid) out[y * w + x] = 1
    }
  }
  return out
}

// 连通域组件信息（一个连通组件的最小包围盒 + 面积 + 原图实际不透明像素数）
interface CompInfo {
  area: number
  minX: number; minY: number; maxX: number; maxY: number
  origArea: number // 原图中该组件的实际不透明像素数（用于密度过滤）
  pixels: number[] // 掩码中的像素索引（回退到原图时作为 flood-fill 种子）
}

// 在给定掩码上做 8 连通域分析（带路径压缩并查集），返回 根→组件信息 的映射。
// mask 中 1 表示固体像素。统计每个组件的面积、包围盒，以及在原图（未腐蚀）上的实际
// 不透明像素数（密度计算用）。掩码为空时返回空 Map。
function collectComponents(mask: Uint8Array, width: number, height: number, data: Uint8ClampedArray, alpha: number): Map<number, CompInfo> {
  const N = width * height
  const labels = new Int32Array(N) // 0 = 空
  const parent: number[] = []

  const find = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]
    let c = x
    while (parent[c] !== c) { const n = parent[c]; parent[c] = r; c = n }
    return r
  }
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }

  let next = 1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x
      if (!mask[idx]) continue
      const cand: number[] = []
      if (x > 0 && mask[idx - 1]) cand.push(labels[idx - 1])
      if (x > 0 && y > 0 && mask[idx - width - 1]) cand.push(labels[idx - width - 1])
      if (y > 0 && mask[idx - width]) cand.push(labels[idx - width])
      if (x < width - 1 && y > 0 && mask[idx - width + 1]) cand.push(labels[idx - width + 1])
      if (cand.length === 0) {
        const l = next++; parent[l] = l; labels[idx] = l
      } else {
        let best = cand[0]
        for (let k = 1; k < cand.length; k++) if (cand[k] < best) best = cand[k]
        labels[idx] = best
        for (let k = 0; k < cand.length; k++) union(best, cand[k])
      }
    }
  }

  if (next === 1) return new Map()

  const comp = new Map<number, CompInfo>()
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x
      const l = labels[idx]
      if (!l) continue
      const root = find(l)
      let info = comp.get(root)
      if (!info) {
        comp.set(root, info = { area: 0, minX: x, minY: y, maxX: x, maxY: y, origArea: 0, pixels: [] })
      }
      info.area++
      if (x < info.minX) info.minX = x
      if (x > info.maxX) info.maxX = x
      if (y < info.minY) info.minY = y
      if (y > info.maxY) info.maxY = y
      // 原图中的实际不透明像素也计入（用于密度计算）
      if (data[idx * 4 + 3] >= alpha) info.origArea++
      info.pixels.push(idx)
    }
  }
  return comp
}

// 腐蚀会把主体边缘向内收缩 radius 像素。这里按相同半径做一次「受约束膨胀」还原真实边界：
// 只在原图不透明像素上扩张，且最多扩张 radius 像素。
// 之所以不用无界 flood-fill：若一条扫描线噪点恰好贯穿主体（截图里就是这种情况），
// flood-fill 会顺着它蔓延到整幅图宽；受约束膨胀只补回被腐蚀吃掉的那一圈，绝不外溢。
function dilatedBoxFromKept(
  keptRoots: number[], comp: Map<number, CompInfo>,
  width: number, height: number, data: Uint8ClampedArray,
  alpha: number, radius: number,
): Rect | null {
  const r = Math.max(0, radius)
  let minX = width, minY = height, maxX = -1, maxY = -1

  for (const root of keptRoots) {
    const info = comp.get(root)
    if (!info) continue

    if (r === 0) {
      // 未腐蚀：组件包围盒即真实包围盒
      if (info.minX < minX) minX = info.minX
      if (info.minY < minY) minY = info.minY
      if (info.maxX > maxX) maxX = info.maxX
      if (info.maxY > maxY) maxY = info.maxY
      continue
    }

    for (const pidx of info.pixels) {
      const px = pidx % width
      const py = (pidx - px) / width
      // 只有位于组件边缘 r 圈内的像素才可能扩展包围盒，内部像素直接跳过（性能优化）
      if (px - info.minX > r && info.maxX - px > r && py - info.minY > r && info.maxY - py > r) continue
      for (let dy = -r; dy <= r; dy++) {
        const ny = py + dy
        if (ny < 0 || ny >= height) continue
        for (let dx = -r; dx <= r; dx++) {
          const nx = px + dx
          if (nx < 0 || nx >= width) continue
          if (data[(ny * width + nx) * 4 + 3] < alpha) continue
          if (nx < minX) minX = nx
          if (nx > maxX) maxX = nx
          if (ny < minY) minY = ny
          if (ny > maxY) maxY = ny
        }
      }
    }
  }

  if (maxX < 0) return null
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
}

export function findMainBodyBox(imgData: ImageData, opts: MainBodyOptions = {}): Rect | null {
  const { width, height, data } = imgData
  const alpha = opts.alphaThreshold ?? 16
  const erodeR = opts.erodeRadius ?? 1
  // 单块最小保留面积设得很低：噪点主要靠 relKeep（相对最大主体比例）过滤，
  // 这样才能保留角色身上真实但较小的部件（如 4×4 的武器），只丢弃相对主体极小的残留。
  const minArea = opts.minComponentArea ?? 4
  const relKeep = opts.relKeep ?? 0.03
  const minDensity = opts.minDensity ?? 0.08
  if (width === 0 || height === 0) return null

  // 第一步：腐蚀预处理 —— 消除细线噪点和孤立点
  const eroded = erodeAlphaMask(data, width, height, erodeR, alpha)

  // 构建原始（未腐蚀）掩码，作为腐蚀把内容全部抹除时的回退
  const rawMask = new Uint8Array(width * height)
  for (let i = 0; i < rawMask.length; i++) rawMask[i] = data[i * 4 + 3] >= alpha ? 1 : 0

  // 第二步：优先用腐蚀掩码做连通域分析；若腐蚀后为空（如纯 1px 线条/稀疏散点被彻底抹除），
  // 则回退到原始掩码，保证"至少给出一个包围盒"而非 null（全噪点图也不会崩溃）。
  let erodedHasContent = false
  for (let i = 0; i < eroded.length; i++) { if (eroded[i]) { erodedHasContent = true; break } }
  const mask = erodedHasContent ? eroded : rawMask
  const comp = collectComponents(mask, width, height, data, alpha)
  if (comp.size === 0) return null

  // 第三步：找出最大组件作为"主体参考"
  let largestArea = 0
  for (const info of comp.values()) {
    if (info.area > largestArea) largestArea = info.area
  }
  const keepArea = Math.max(minArea, Math.floor(largestArea * relKeep))

  // 第四步：过滤并收集保留组件的 root（面积 + 密度双重过滤）
  const keptRoots: number[] = []
  for (const [root, info] of comp) {
    if (info.area < keepArea) continue
    const boxArea = (info.maxX - info.minX + 1) * (info.maxY - info.minY + 1)
    if (boxArea > 0 && info.origArea / boxArea < minDensity) continue
    keptRoots.push(root)
  }

  let finalRoots = keptRoots
  if (finalRoots.length === 0) {
    let bestRoot = -1, bestDensity = -1
    for (const [root, info] of comp) {
      const boxArea = (info.maxX - info.minX + 1) * (info.maxY - info.minY + 1)
      const d = boxArea > 0 ? info.origArea / boxArea : 0
      if (d > bestDensity) { bestDensity = d; bestRoot = root }
    }
    if (bestRoot < 0) return null
    finalRoots = [bestRoot]
  }

  // 第五步：按腐蚀半径做受约束膨胀，还原真实主体包围盒（补回被腐蚀收缩的边缘）
  // 若走的是原图回退掩码（没真正腐蚀过），则无需膨胀
  return dilatedBoxFromKept(finalRoots, comp, width, height, data, alpha, erodedHasContent ? erodeR : 0)
}

// ============ 精灵图网格自动识别 ============
// 上传精灵图（单张含多帧的雪碧图）时，自动推断列数/行数，免去手填。
// 算法分两层：
//   1) 透明间隙检测：逐列/逐行扫描 alpha 最小值，整列/整行透明（<16）即视为帧间隙；
//      统计内容段数量 → 候选列数/行数，并要求各段宽度一致（方差校验）避免误判。
//   2) 紧密排列回退：无透明间隙的雪碧图，用"网格线透明度打分"——对每个候选列数，
//      计算内部网格线上像素的平均 alpha，越低说明帧之间越存在内容稀疏的接缝，
//      取分数最低（接缝最明显）的列×行组合作为推断结果。

// 统计 0/1 数组中的连续段数量与各段宽度
function countSegments(arr: Uint8Array): { count: number; widths: number[] } {
  let count = 0
  let inSeg = false
  let curW = 0
  const widths: number[] = []
  for (let i = 0; i < arr.length; i++) {
    if (arr[i]) {
      if (!inSeg) { inSeg = true; curW = 0 }
      curW++
    } else {
      if (inSeg) { inSeg = false; count++; widths.push(curW) }
    }
  }
  if (inSeg) { count++; widths.push(curW) }
  return { count, widths }
}

// 校验段宽一致性：宽度差异过大（方差 > 均值*0.3）视为非规则网格，返回 0
function validateSegments(seg: { count: number; widths: number[] }): number {
  if (seg.count <= 1) return 0
  const avg = seg.widths.reduce((a, b) => a + b, 0) / seg.widths.length
  const variance = seg.widths.reduce((s, w) => s + (w - avg) ** 2, 0) / seg.widths.length
  if (variance > avg * 0.3) return 0
  return seg.count
}

// 紧密排列回退：按网格线平均透明度打分推断规则网格
function inferGridBySeparators(imgData: ImageData): { cols: number; rows: number } {
  const { width, height, data } = imgData
  const maxCols = Math.min(32, Math.floor(width / 8))
  let best = { cols: 1, rows: 1, score: 256 }
  for (let cols = 1; cols <= maxCols; cols++) {
    const rows = Math.max(1, Math.round((height * cols) / width))
    if (rows < 1) continue
    const cellW = width / cols
    const cellH = height / rows
    if (cellW < 8 || cellH < 8) continue
    let sum = 0
    let cnt = 0
    // 内部竖线
    for (let c = 1; c < cols; c++) {
      const x = Math.round(c * cellW)
      if (x <= 0 || x >= width) continue
      for (let y = 0; y < height; y++) { sum += data[(y * width + x) * 4 + 3]; cnt++ }
    }
    // 内部横线
    for (let r = 1; r < rows; r++) {
      const y = Math.round(r * cellH)
      if (y <= 0 || y >= height) continue
      for (let x = 0; x < width; x++) { sum += data[(y * width + x) * 4 + 3]; cnt++ }
    }
    const score = cnt > 0 ? sum / cnt : 256
    if (score < best.score) best = { cols, rows, score }
  }
  // 最佳分数仍接近不透明（无明显接缝）→ 回退单帧
  if (best.score > 60) return { cols: 1, rows: 1 }
  return { cols: best.cols, rows: best.rows }
}

/**
 * 自动识别精灵图的列数/行数
 * @returns { cols, rows }（rows 至少为 1，调用方据此切分）
 *
 * 注意：此处统计的是"间隙段"数量（gapCols / gapRows），列数 = 间隙段数 + 1。
 * 列/行是否算间隙用"不透明像素占比"判断（而非最小 alpha），因为 2D 网格中
 * 内容列会穿过水平间隙行，用最小 alpha 会把内容列误判为间隙。
 */
export function detectSpriteGrid(imgData: ImageData): { cols: number; rows: number } {
  const { width, height, data } = imgData
  if (width < 8 || height < 8) return { cols: 1, rows: 1 }

  // 1) 透明间隙检测：某列/行的不透明像素占比低于阈值 → 视为帧间隙
  const GAP_FRAC = 0.12
  const colGap = new Uint8Array(width)
  for (let x = 0; x < width; x++) {
    let opaque = 0
    for (let y = 0; y < height; y++) {
      if (data[(y * width + x) * 4 + 3] >= 16) opaque++
    }
    colGap[x] = (opaque / height) < GAP_FRAC ? 1 : 0
  }
  const rowGap = new Uint8Array(height)
  for (let y = 0; y < height; y++) {
    let opaque = 0
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] >= 16) opaque++
    }
    rowGap[y] = (opaque / width) < GAP_FRAC ? 1 : 0
  }

  const colSeg = countSegments(colGap)
  const rowSeg = countSegments(rowGap)
  const gapCols = validateSegments(colSeg)
  const gapRows = validateSegments(rowSeg)

  // 间隙段数 + 1 = 帧数
  if (gapCols > 0 && gapRows > 0) return { cols: gapCols + 1, rows: gapRows + 1 }
  if (gapCols > 0 && gapRows === 0) {
    const cellW = width / (gapCols + 1)
    return { cols: gapCols + 1, rows: Math.max(1, Math.round(height / cellW)) }
  }
  if (gapCols === 0 && gapRows > 0) {
    const cellH = height / (gapRows + 1)
    return { cols: Math.max(1, Math.round(width / cellH)), rows: gapRows + 1 }
  }

  // 2) 紧密排列（无透明间隙）：网格线透明度打分推断
  return inferGridBySeparators(imgData)
}

// 基于透明间隙检测非均匀网格边界。
// 适用于行/列间距不均匀但存在明显透明间隙的雪碧图；若某轴间隙不明显/不可靠，则该轴返回 null，调用方回退到均匀切分。
export interface GridBoundaries {
  xs: number[] | null // length = cols + 1
  ys: number[] | null // length = rows + 1
}

export function detectGapBoundaries(
  imgData: ImageData,
  cols: number,
  rows: number
): GridBoundaries {
  const { width, height, data } = imgData
  const empty: GridBoundaries = { xs: null, ys: null }
  if (cols < 1 || rows < 1 || width < 8 || height < 8) return empty

  // 计算每列/每行的 alpha 总和（对半透明/稀疏内容更敏感，避免只统计不透明像素时漏掉淡色帧）
  const colProj = new Float64Array(width)
  for (let x = 0; x < width; x++) {
    let sum = 0
    for (let y = 0; y < height; y++) sum += data[(y * width + x) * 4 + 3]
    colProj[x] = sum
  }
  const rowProj = new Float64Array(height)
  for (let y = 0; y < height; y++) {
    let sum = 0
    for (let x = 0; x < width; x++) sum += data[(y * width + x) * 4 + 3]
    rowProj[y] = sum
  }

  function findBoundaries(proj: Float64Array, count: number, minGapPx: number): number[] | null {
    const n = proj.length
    if (count <= 1) return [0, n]

    // 把低不透明区域识别为"间隙段"（处理完全平坦的间隙，避免 strict local-minima 漏检）
    const maxVal = Math.max(1, ...proj)
    const GAP_THRESHOLD = 0.05
    const inGap = new Uint8Array(n)
    for (let i = 0; i < n; i++) inGap[i] = proj[i] / maxVal <= GAP_THRESHOLD ? 1 : 0

    const gaps: { start: number; end: number; avgVal: number; touchesEdge: boolean }[] = []
    let start = -1
    for (let i = 0; i <= n; i++) {
      const isGap = i < n && inGap[i]
      if (isGap && start === -1) start = i
      if (!isGap && start !== -1) {
        let sum = 0
        for (let k = start; k < i; k++) sum += proj[k]
        gaps.push({ start, end: i, avgVal: sum / (i - start), touchesEdge: start === 0 || i === n })
        start = -1
      }
    }

    // 只取不贴边的内部间隙作为帧间边界候选
    const internalGaps = gaps.filter(g => !g.touchesEdge)
    if (internalGaps.length < count - 1) return null

    // 按平均不透明度排序（越低越像间隙），并保证间距
    internalGaps.sort((a, b) => a.avgVal - b.avgVal)
    const selected: number[] = []
    for (const g of internalGaps) {
      const center = Math.floor((g.start + g.end) / 2)
      if (selected.some(s => Math.abs(s - center) < minGapPx)) continue
      selected.push(center)
      if (selected.length === count - 1) break
    }
    if (selected.length < count - 1) return null
    selected.sort((a, b) => a - b)
    return [0, ...selected, n]
  }

  // 校验边界是否合理：各段尺寸差异不能过大（避免把内容内部透明误判为间隙）
  // 精灵图通常是均匀网格设计；非均匀间隙往往是导出工具伪影或内部透明区被误读。
  // 严格阈值：cv>0.15 或 最大/最小>1.4 即视为不可靠，回退到均匀切分。
  function validateBoundaries(boundaries: number[] | null, expectedCount: number, fullLen: number): number[] | null {
    if (!boundaries || boundaries.length !== expectedCount + 1) return null
    if (boundaries[0] !== 0 || boundaries[boundaries.length - 1] !== fullLen) return null
    for (let i = 1; i < boundaries.length; i++) {
      if (boundaries[i] <= boundaries[i - 1]) return null
    }
    if (expectedCount <= 1) return boundaries
    const sizes: number[] = []
    for (let i = 0; i < boundaries.length - 1; i++) sizes.push(boundaries[i + 1] - boundaries[i])
    const minSize = Math.min(...sizes)
    const maxSize = Math.max(...sizes)
    if (minSize < 8) return null
    const avg = sizes.reduce((a, b) => a + b, 0) / sizes.length
    const variance = sizes.reduce((s, w) => s + (w - avg) ** 2, 0) / sizes.length
    const cv = Math.sqrt(variance) / avg
    // 严格校验：变异系数 > 0.15 或 极端尺寸比 > 1.4 → 不可靠，回退均匀网格
    if (cv > 0.15) return null
    if (maxSize / minSize > 1.4) return null
    return boundaries
  }

  const rawXs = findBoundaries(colProj, cols, Math.max(8, Math.floor(width / cols / 4)))
  const rawYs = findBoundaries(rowProj, rows, Math.max(8, Math.floor(height / rows / 4)))
  return {
    xs: validateBoundaries(rawXs, cols, width),
    ys: validateBoundaries(rawYs, rows, height),
  }
}

// 裁剪掉透明边缘，返回裁剪后的 ImageData + 边界 + 偏移
// strict=true 时使用严格 alpha 阈值（>=16），忽略半透明抗锯齿边缘，得到更紧凑的内容边界
// useMainBody=true（默认）：先识别主体（连通域分析，忽略抠图残留的小噪点），用主体包围盒替代原始 alpha 包围盒
function trimImageData(imgData: ImageData, strict: boolean, useMainBody = true): TrimResult {
  const bounds = strict ? detectContentBoundsStrict(imgData) : detectContentBounds(imgData)
  if (!bounds) {
    // 全透明：返回 1x1 透明像素
    return {
      data: createImageData(1, 1),
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      offset: { x: 0, y: 0 },
    }
  }

  // 主体识别：忽略抠图残留的小像素块，用主体包围盒替代原始 alpha 包围盒
  const mainBox = useMainBody
    ? findMainBodyBox(imgData, { alphaThreshold: strict ? 16 : 1 })
    : null
  const finalBounds = mainBox ?? bounds

  const { x, y, w, h } = finalBounds
  const trimmed = createImageData(w, h)

  // 逐行复制像素
  for (let row = 0; row < h; row++) {
    const srcStart = ((y + row) * imgData.width + x) * 4
    const dstStart = row * w * 4
    for (let i = 0; i < w * 4; i++) {
      trimmed.data[dstStart + i] = imgData.data[srcStart + i]
    }
  }

  return {
    data: trimmed,
    bounds,
    offset: { x, y },
  }
}

// 裁剪掉透明边缘（非严格阈值：alpha > 0 即算内容），返回裁剪后的 ImageData + 边界 + 偏移
export function trimFrame(imgData: ImageData, useMainBody = true): TrimResult {
  return trimImageData(imgData, false, useMainBody)
}

// 核心归一化函数：所有帧 trim → 统一参考高度 → 等比缩放 → 放置到统一画布
export function normalizeToUniformCanvas(
  frames: ImageData[],
  opts: NormalizeOptions
): NormalizedFrame[] {
  // 第一步：所有帧 trim
  const trimmed = frames.map(f => trimFrame(f))

  // 第二步：确定统一的缩放比例（关键：所有帧用同一 scale 才能保留相对大小）
  // Bug 修复：之前只按高度约束，宽度可能溢出画布导致内容被裁掉
  // 现在同时按宽高约束，取较小者确保完整显示
  let scale: number
  if (opts.scaleMode === 'max') {
    // 保留相对大小：所有帧用同一 scale，让最大内容宽高的帧都能刚好放进画布
    const maxContentH = Math.max(...trimmed.map(t => t.bounds.h || 1))
    const maxContentW = Math.max(...trimmed.map(t => t.bounds.w || 1))
    const scaleH = (opts.canvasH - opts.padding * 2) / maxContentH
    const scaleW = (opts.canvasW - opts.padding * 2) / maxContentW
    scale = Math.min(scaleH, scaleW) // 取较小者，确保宽高都能容纳
  } else if (opts.scaleMode === 'fit') {
    // 强制等高：每帧独立缩放至画布可用高度（抹平角色间高度差异）
    // Bug 修复：同时约束宽度，避免宽帧被裁
    scale = 0 // 标记为逐帧计算，下方单独处理
  } else {
    // custom 模式：用户自定义全局缩放比例
    scale = opts.customScale ?? 1
  }

  // 第三步：逐帧等比缩放 + 放置到统一画布
  return trimmed.map((t, i) => {
    // fit 模式逐帧计算 scale（强制等高 + 宽度约束）；其他模式用统一 scale
    const frameScale = opts.scaleMode === 'fit'
      ? Math.min(
          (opts.canvasH - opts.padding * 2) / Math.max(1, t.bounds.h),
          (opts.canvasW - opts.padding * 2) / Math.max(1, t.bounds.w)
        )
      : scale

    const scaledW = Math.max(1, Math.round(t.bounds.w * frameScale))
    const scaledH = Math.max(1, Math.round(t.bounds.h * frameScale))

    // 计算放置位置（按 align 对齐）
    let x: number, y: number
    if (opts.align === 'bottom-center') {
      x = Math.round((opts.canvasW - scaledW) / 2)
      y = opts.canvasH - scaledH - opts.padding
    } else if (opts.align === 'center') {
      x = Math.round((opts.canvasW - scaledW) / 2)
      y = Math.round((opts.canvasH - scaledH) / 2)
    } else {
      // top-center
      x = Math.round((opts.canvasW - scaledW) / 2)
      y = opts.padding
    }

    // 创建统一画布，绘制缩放后的图像
    const canvas = createImageData(opts.canvasW, opts.canvasH)
    const scaled = scaleImageData(t.data, scaledW, scaledH)

    // 把缩放后的图像放到画布的 (x, y) 位置
    for (let row = 0; row < scaledH; row++) {
      for (let col = 0; col < scaledW; col++) {
        const dx = x + col
        const dy = y + row
        if (dx < 0 || dx >= opts.canvasW || dy < 0 || dy >= opts.canvasH) continue
        const srcIdx = (row * scaledW + col) * 4
        const dstIdx = (dy * opts.canvasW + dx) * 4
        canvas.data[dstIdx] = scaled.data[srcIdx]
        canvas.data[dstIdx + 1] = scaled.data[srcIdx + 1]
        canvas.data[dstIdx + 2] = scaled.data[srcIdx + 2]
        canvas.data[dstIdx + 3] = scaled.data[srcIdx + 3]
      }
    }

    return {
      data: canvas,
      meta: {
        index: i,
        sourceBounds: t.bounds,
        scale: frameScale,
        canvasOffset: { x, y },
        anchor: { x: x + scaledW / 2, y: y + scaledH },
      },
    }
  })
}

// 计算图像脚底区域的水平对齐锚点（用于 body-anchor 对齐）
// 策略：固定像素高度的「脚底区域」包围盒中心。
//
// 为什么用固定像素而非比例：
//   - 比例方式（0.2/0.3/0.4）的问题：帧高不同 → 脚底区域实际像素数不同
//   - 688px 的 30% = 206px，武器下劈时武器杆进入此区域 → 包围盒被撑偏
//   - 固定 50px 脚底区：只包含脚掌/鞋底，武器永远到不了这里
//
// 算法：
//   1. 取图像底部 FOOT_ZONE_PX（50）行作为纯脚底区域
//   2. 在该区域内找 alpha>=16 像素的水平包围盒
//   3. 返回包围盒几何中心
//   4. 全透明时回退画布中心；偏离超 30% 钳位保底
const FOOT_ZONE_PX = 50

function getBottomAnchorX(imgData: ImageData): number {
  const { width, height, data } = imgData
  // 固定 50px 脚底区（不足 50px 时用整个图像高度）
  const zoneH = Math.min(FOOT_ZONE_PX, height)
  const startRow = height - zoneH

  let minX = width
  let maxX = -1
  for (let y = startRow; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] >= 16) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
      }
    }
  }

  // 脚底区全透明 → 回退几何中心
  if (maxX < 0) return width / 2

  const boxCenter = (minX + maxX) / 2

  // 安全钳位：偏离中心超 30% 时回退（防止单脚着地等极端情况）
  const center = width / 2
  if (Math.abs(boxCenter - center) > width * 0.3) return center

  return boxCenter
}

// 批量 trim + 对齐：去除每帧透明边后统一到相同画布尺寸，按 align 放置（不缩放内容）。
// 适用于"角色统一"的去空白场景：所有帧按同一锚点（默认 bottom-center）对齐，避免相对偏移。
// strict（默认 true）：用严格 alpha 阈值（>=16）吃掉半透明抗锯齿边缘，使统一单元格更紧凑（最小留白）。
//
// bottom-center 对齐：使用固定 50px 脚底区域的包围盒中心作为锚点。
// 只看脚掌/鞋底区域（固定像素，不按比例），武器等上部延伸物永远影响不到。
// 所有帧的脚底包围盒中心对齐到画布水平中点 → 角色站得稳。
export function trimAndAlignFrames(
  frames: ImageData[],
  opts: { align?: AlignMode; strict?: boolean; useMainBody?: boolean } = {}
): { data: ImageData; width: number; height: number }[] {
  const align = opts.align || 'bottom-center'
  const strict = opts.strict !== false
  const useBody = opts.useMainBody !== false  // 默认启用主体识别（向后兼容）

  // 1. 每帧 trim（strict 阈值控制 alpha 下限；useMainBody 控制是否做主体识别）
  const trimmed = frames.map(f => trimImageData(f, strict, useBody))

  // 2. 取最大内容尺寸作为统一画布
  let maxW = 1
  let maxH = 1
  for (const t of trimmed) {
    if (t.bounds.w > maxW) maxW = t.bounds.w
    if (t.bounds.h > maxH) maxH = t.bounds.h
  }

  // 3. 按 align 把每帧内容放到统一画布上
  if (align === 'bottom-center') {
    // 改进版 bottom-center：用底部区域 alpha 加权中心对齐（body-anchor）
    const targetCenterX = maxW / 2
    return trimmed.map(t => {
      const bottomCX = getBottomAnchorX(t.data)
      const x = Math.round(targetCenterX - bottomCX)
      const y = maxH - t.bounds.h

      const canvas = createImageData(maxW, maxH)
      for (let row = 0; row < t.bounds.h; row++) {
        for (let col = 0; col < t.bounds.w; col++) {
          const dx = x + col
          const dy = y + row
          if (dx < 0 || dx >= maxW || dy < 0 || dy >= maxH) continue
          const srcIdx = (row * t.bounds.w + col) * 4
          const dstIdx = (dy * maxW + dx) * 4
          canvas.data[dstIdx] = t.data.data[srcIdx]
          canvas.data[dstIdx + 1] = t.data.data[srcIdx + 1]
          canvas.data[dstIdx + 2] = t.data.data[srcIdx + 2]
          canvas.data[dstIdx + 3] = t.data.data[srcIdx + 3]
        }
      }
      return { data: canvas, width: maxW, height: maxH }
    })
  }

  // bottom：脚底齐平（各自尺寸）—— 高度统一为 maxH 使脚底对齐同一基线，宽度保留每帧自然宽度
  if (align === 'bottom') {
    return trimmed.map(t => {
      const w = Math.max(1, t.bounds.w)
      const h = maxH
      const y = maxH - t.bounds.h
      const canvas = createImageData(w, h)
      for (let row = 0; row < t.bounds.h; row++) {
        for (let col = 0; col < t.bounds.w; col++) {
          const dy = y + row
          if (dy < 0 || dy >= h) continue
          const srcIdx = (row * t.bounds.w + col) * 4
          const dstIdx = (dy * w + col) * 4
          canvas.data[dstIdx] = t.data.data[srcIdx]
          canvas.data[dstIdx + 1] = t.data.data[srcIdx + 1]
          canvas.data[dstIdx + 2] = t.data.data[srcIdx + 2]
          canvas.data[dstIdx + 3] = t.data.data[srcIdx + 3]
        }
      }
      return { data: canvas, width: w, height: h }
    })
  }

  // center / top-center：保持原有几何居中逻辑
  return trimmed.map(t => {
    let x = 0
    let y = 0
    if (align === 'center') {
      x = Math.round((maxW - t.bounds.w) / 2)
      y = Math.round((maxH - t.bounds.h) / 2)
    } else {
      // top-center
      x = Math.round((maxW - t.bounds.w) / 2)
      y = 0
    }

    const canvas = createImageData(maxW, maxH)
    for (let row = 0; row < t.bounds.h; row++) {
      for (let col = 0; col < t.bounds.w; col++) {
        const dx = x + col
        const dy = y + row
        if (dx < 0 || dx >= maxW || dy < 0 || dy >= maxH) continue
        const srcIdx = (row * t.bounds.w + col) * 4
        const dstIdx = (dy * maxW + dx) * 4
        canvas.data[dstIdx] = t.data.data[srcIdx]
        canvas.data[dstIdx + 1] = t.data.data[srcIdx + 1]
        canvas.data[dstIdx + 2] = t.data.data[srcIdx + 2]
        canvas.data[dstIdx + 3] = t.data.data[srcIdx + 3]
      }
    }
    return { data: canvas, width: maxW, height: maxH }
  })
}

// 锚点对齐：用户为每帧点击设置锚点（通常是脚底），所有帧按锚点对齐到画布同一位置
export function alignByAnchor(
  frames: ImageData[],
  anchors: { x: number; y: number }[],
  opts: NormalizeOptions
): NormalizedFrame[] {
  return frames.map((imgData, i) => {
    const anchor = anchors[i] || { x: imgData.width / 2, y: imgData.height }
    const trimmed = trimFrame(imgData)

    // trim 后的锚点位置 = 原锚点 - trim 偏移
    const trimmedAnchorX = anchor.x - trimmed.offset.x
    const trimmedAnchorY = anchor.y - trimmed.offset.y

    // 统一画布上的锚点位置（底部居中）
    const targetAnchorX = opts.canvasW / 2
    const targetAnchorY = opts.canvasH - opts.padding

    // 计算放置位置：使 trim 后的锚点对齐到目标锚点
    const x = Math.round(targetAnchorX - trimmedAnchorX)
    const y = Math.round(targetAnchorY - trimmedAnchorY)

    // 创建统一画布，把 trim 后的图像放到 (x, y)
    const canvas = createImageData(opts.canvasW, opts.canvasH)
    for (let row = 0; row < trimmed.data.height; row++) {
      for (let col = 0; col < trimmed.data.width; col++) {
        const dx = x + col
        const dy = y + row
        if (dx < 0 || dx >= opts.canvasW || dy < 0 || dy >= opts.canvasH) continue
        const srcIdx = (row * trimmed.data.width + col) * 4
        const dstIdx = (dy * opts.canvasW + dx) * 4
        canvas.data[dstIdx] = trimmed.data.data[srcIdx]
        canvas.data[dstIdx + 1] = trimmed.data.data[srcIdx + 1]
        canvas.data[dstIdx + 2] = trimmed.data.data[srcIdx + 2]
        canvas.data[dstIdx + 3] = trimmed.data.data[srcIdx + 3]
      }
    }

    return {
      data: canvas,
      meta: {
        index: i,
        sourceBounds: trimmed.bounds,
        scale: 1,
        canvasOffset: { x, y },
        anchor: { x: targetAnchorX, y: targetAnchorY },
      },
    }
  })
}

// 基准线缩放：所有帧底部对齐到 baselineY，按 targetHeight 等比缩放
export function normalizeByBaseline(
  frames: ImageData[],
  opts: {
    canvasW: number
    canvasH: number
    targetHeight: number
    baselineY: number
  }
): NormalizedFrame[] {
  return frames.map((imgData, i) => {
    const trimmed = trimFrame(imgData)

    // 等比缩放使内容高度等于 targetHeight
    const scale = opts.targetHeight / trimmed.bounds.h
    const scaledW = Math.max(1, Math.round(trimmed.bounds.w * scale))
    const scaledH = Math.max(1, Math.round(trimmed.bounds.h * scale))
    const scaled = scaleImageData(trimmed.data, scaledW, scaledH)

    // 底部对齐到 baselineY，水平居中
    const x = Math.round((opts.canvasW - scaledW) / 2)
    const y = Math.round(opts.baselineY - scaledH)

    const canvas = createImageData(opts.canvasW, opts.canvasH)
    for (let row = 0; row < scaledH; row++) {
      for (let col = 0; col < scaledW; col++) {
        const dx = x + col
        const dy = y + row
        if (dx < 0 || dx >= opts.canvasW || dy < 0 || dy >= opts.canvasH) continue
        const srcIdx = (row * scaledW + col) * 4
        const dstIdx = (dy * opts.canvasW + dx) * 4
        canvas.data[dstIdx] = scaled.data[srcIdx]
        canvas.data[dstIdx + 1] = scaled.data[srcIdx + 1]
        canvas.data[dstIdx + 2] = scaled.data[srcIdx + 2]
        canvas.data[dstIdx + 3] = scaled.data[srcIdx + 3]
      }
    }

    return {
      data: canvas,
      meta: {
        index: i,
        sourceBounds: trimmed.bounds,
        scale,
        canvasOffset: { x, y },
        anchor: { x: x + scaledW / 2, y: opts.baselineY },
      },
    }
  })
}

// ============ 工具函数：URL ↔ ImageData 转换 ============

// 从图片 URL 加载为 ImageData
export async function urlToImageData(url: string): Promise<ImageData> {
  const img = await loadImage(url)
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(0, 0, canvas.width, canvas.height)
}

// ImageData 转为 canvas DataURL（PNG）
export function imageDataToDataURL(imgData: ImageData): string {
  const canvas = document.createElement('canvas')
  canvas.width = imgData.width
  canvas.height = imgData.height
  canvas.getContext('2d')!.putImageData(imgData, 0, 0)
  return canvas.toDataURL('image/png')
}

/**
 * 自动检测精灵图的行数：扫描水平方向上的全透明像素行（行间间隙）
 * 算法：逐行扫描，统计每行非透明像素数量，找出"内容行"和"间隙行"
 *   - 内容行：非透明像素数 > 0
 *   - 间隙行：非透明像素数 = 0（整行透明）
 * 行数 = 间隙行分隔的内容行连续段数量
 * 若整张图无透明间隙（帧紧挨在一起），回退到按 cellW 等分推断
 *
 * @param imgData 精灵图像素
 * @param cols 列数（用于回退推断）
 * @returns 推断的行数（至少 1）
 */
function detectSpriteRows(imgData: ImageData, cols: number): number {
  const { width, height, data } = imgData
  const cellW = width / cols
  // 逐行统计非透明像素数量
  const rowHasContent = new Uint8Array(height)
  for (let y = 0; y < height; y++) {
    let hasContent = false
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] >= 16) { hasContent = true; break }
    }
    rowHasContent[y] = hasContent ? 1 : 0
  }
  // 找出内容行的连续段（被全透明行分隔），每段算一行
  let rowCount = 0
  let inContent = false
  for (let y = 0; y < height; y++) {
    if (rowHasContent[y] && !inContent) {
      // 进入新的内容段
      rowCount++
      inContent = true
    } else if (!rowHasContent[y]) {
      // 间隙行
      inContent = false
    }
  }
  // 若检测到至少 1 行，返回检测结果
  if (rowCount > 0) return rowCount
  // 回退：无透明间隙，按 cellW 等分推断（假设正方形 cell）
  const inferredByWidth = Math.max(1, Math.round(height / cellW))
  const expectedH = inferredByWidth * cellW
  if (Math.abs(height - expectedH) <= cellW * 0.1) {
    return inferredByWidth
  }
  return Math.max(1, Math.floor(height / Math.round(cellW)))
}

/**
 * 精灵图按帧去除空白：切分精灵图为独立帧单元，对每个单元 trim，重新排列
 * 比整体 trim 效果更强：能去除帧与帧之间的空白，而非仅去除最外圈
 * alpha >= 16 才算内容（半透明边缘 1-15 视为透明，避免噪点影响）
 *
 * @param imgData 精灵图整体像素
 * @param cols 列数
 * @param rows 行数（0 时自动推断）
 * @returns trim 后重新排列的精灵图 ImageData；若无法切分则返回原图
 */
export function trimSpriteSheetByCells(
  imgData: ImageData,
  cols: number,
  rows = 0
): ImageData {
  const totalW = imgData.width
  const totalH = imgData.height
  if (cols <= 0) cols = 1
  // 用浮点 cellW/cellH，切分时用 Math.round 精确定位，避免取整误差导致帧被切割
  const cellW = totalW / cols
  if (cellW < 1) return imgData
  // 自动推断行数：扫描水平方向上的全透明像素行（行间间隙），更精确地切分行
  // 之前用"假设正方形 cell"推断，对非正方形帧会误判行数导致切割精灵图
  let actualRows: number
  if (rows > 0) {
    actualRows = rows
  } else {
    actualRows = detectSpriteRows(imgData, cols)
  }
  const cellH = totalH / actualRows
  if (cellH < 1) return imgData

  // 切分每个单元并 trim（使用严格 alpha 阈值）
  // 关键修复：记录每帧 trim 前的原始尺寸和 trim 后的内容偏移，
  // 重排时用统一的新 cell 尺寸，但每帧内容在 cell 内按原始相对位置居中放置
  // 这样避免位置错乱（特别是中间列帧被错误切割）
  const trimmedCells: {
    data: ImageData
    w: number
    h: number
    origW: number  // 原始 cell 宽度
    origH: number  // 原始 cell 高度
    offsetX: number  // trim 后内容在原始 cell 中的 x 偏移
    offsetY: number  // trim 后内容在原始 cell 中的 y 偏移
  }[] = []
  let maxTrimW = 1, maxTrimH = 1
  for (let r = 0; r < actualRows; r++) {
    for (let c = 0; c < cols; c++) {
      // 用 Math.round 精确定位每个 cell 的起始和结束，避免取整误差切割帧内容
      const startX = Math.round(c * cellW)
      const endX = Math.round((c + 1) * cellW)
      const startY = Math.round(r * cellH)
      const endY = Math.round((r + 1) * cellH)
      const w = endX - startX
      const h = endY - startY
      if (w <= 0 || h <= 0) {
        trimmedCells.push({ data: createImageData(1, 1), w: 1, h: 1, origW: 1, origH: 1, offsetX: 0, offsetY: 0 })
        continue
      }
      // 提取单元像素
      const cellData = extractCellPixels(imgData, startX, startY, w, h)
      // 用严格 alpha 阈值 trim；主体识别忽略抠图残留的小噪点（无主体时回退严格阈值）
      const bounds = findMainBodyBox(cellData, { alphaThreshold: 16 }) ?? detectContentBoundsStrict(cellData)
      if (!bounds) {
        // 全透明单元：占位
        trimmedCells.push({ data: createImageData(1, 1), w: 1, h: 1, origW: w, origH: h, offsetX: 0, offsetY: 0 })
        continue
      }
      const trimmed = extractCellPixels(cellData, bounds.x, bounds.y, bounds.w, bounds.h)
      trimmedCells.push({
        data: trimmed,
        w: bounds.w,
        h: bounds.h,
        origW: w,
        origH: h,
        offsetX: bounds.x,
        offsetY: bounds.y,
      })
      if (bounds.w > maxTrimW) maxTrimW = bounds.w
      if (bounds.h > maxTrimH) maxTrimH = bounds.h
    }
  }

  // 重新排列到新的精灵图
  // 关键修复：保持每帧在原 cell 中的相对位置，不使用居中对齐
  // 之前用 Math.floor((newCell - cell) / 2) 居中导致位置错乱：
  //   - 例如 9x2 精灵图第一行最后三帧被垂直居中，与其他帧不对齐
  // 现在用归一化相对位置：relativeX = offsetX / origW，再映射到新 cell
  // 这样每帧内容在新 cell 内的相对位置与原 cell 一致，保持行列布局
  const newCellW = maxTrimW
  const newCellH = maxTrimH
  const result = createImageData(cols * newCellW, actualRows * newCellH)
  for (let i = 0; i < trimmedCells.length; i++) {
    const cell = trimmedCells[i]
    const c = i % cols
    const r = Math.floor(i / cols)
    const cellOffsetX = c * newCellW
    const cellOffsetY = r * newCellH
    // 归一化原 cell 中的内容相对位置（0-1），再映射到新 cell 的可用空间
    // 可用空间 = newCellW - cell.w（内容尺寸），确保不越界
    const availX = Math.max(0, newCellW - cell.w)
    const availY = Math.max(0, newCellH - cell.h)
    const relativeX = cell.origW > 0 ? cell.offsetX / cell.origW : 0
    const relativeY = cell.origH > 0 ? cell.offsetY / cell.origH : 0
    const padX = Math.round(relativeX * availX)
    const padY = Math.round(relativeY * availY)
    const baseX = cellOffsetX + padX
    const baseY = cellOffsetY + padY
    // 复制 trim 后的单元到新位置（按原相对位置对齐，非居中）
    for (let y = 0; y < cell.h; y++) {
      for (let x = 0; x < cell.w; x++) {
        const srcIdx = (y * cell.w + x) * 4
        const dstIdx = ((baseY + y) * result.width + (baseX + x)) * 4
        result.data[dstIdx] = cell.data.data[srcIdx]
        result.data[dstIdx + 1] = cell.data.data[srcIdx + 1]
        result.data[dstIdx + 2] = cell.data.data[srcIdx + 2]
        result.data[dstIdx + 3] = cell.data.data[srcIdx + 3]
      }
    }
  }
  return result
}

// 从源 ImageData 中提取指定矩形区域的像素
function extractCellPixels(
  src: ImageData,
  startX: number,
  startY: number,
  w: number,
  h: number
): ImageData {
  const out = createImageData(w, h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const srcIdx = ((startY + y) * src.width + (startX + x)) * 4
      const dstIdx = (y * w + x) * 4
      out.data[dstIdx] = src.data[srcIdx]
      out.data[dstIdx + 1] = src.data[srcIdx + 1]
      out.data[dstIdx + 2] = src.data[srcIdx + 2]
      out.data[dstIdx + 3] = src.data[srcIdx + 3]
    }
  }
  return out
}
