// 导入 vitest 测试工具与待测函数
import { describe, it, expect } from 'vitest'
import { detectContentBounds, detectContentBoundsStrict, trimFrame, trimAndAlignFrames, detectSpriteGrid, detectGapBoundaries, findMainBodyBox } from './spriteBounds'
// 复用 matting.ts 的 ctxCreateImageData（兼容 jsdom 环境下缺少全局 ImageData 构造函数）
import { ctxCreateImageData } from './matting'

// 创建测试用 ImageData（通过 canvas context 创建，兼容 jsdom）
function makeImageData(w: number, h: number, fill: (x: number, y: number) => [number, number, number, number]): ImageData {
  const img = ctxCreateImageData(w, h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y)
      const i = (y * w + x) * 4
      img.data[i] = r
      img.data[i + 1] = g
      img.data[i + 2] = b
      img.data[i + 3] = a
    }
  }
  return img
}

describe('spriteBounds: detectContentBounds', () => {
  // 全透明图应返回 null
  it('全透明图返回 null', () => {
    const img = makeImageData(4, 4, () => [0, 0, 0, 0])
    expect(detectContentBounds(img)).toBeNull()
  })

  // 满图不透明：边界等于整图
  it('满图不透明：边界等于整图', () => {
    const img = makeImageData(4, 4, () => [255, 0, 0, 255])
    expect(detectContentBounds(img)).toEqual({ x: 0, y: 0, w: 4, h: 4 })
  })

  // 中心有内容：边界正确缩小
  it('中心 2x2 内容：边界为 (1,1,2,2)', () => {
    const img = makeImageData(4, 4, (x, y) => {
      const inCenter = x >= 1 && x <= 2 && y >= 1 && y <= 2
      return inCenter ? [255, 0, 0, 255] : [0, 0, 0, 0]
    })
    expect(detectContentBounds(img)).toEqual({ x: 1, y: 1, w: 2, h: 2 })
  })

  // 部分透明（alpha=128）仍算内容
  it('半透明像素也算内容', () => {
    const img = makeImageData(3, 3, (x, y) => {
      return x === 1 && y === 1 ? [0, 255, 0, 128] : [0, 0, 0, 0]
    })
    expect(detectContentBounds(img)).toEqual({ x: 1, y: 1, w: 1, h: 1 })
  })
})

describe('spriteBounds: trimFrame', () => {
  // trim 后尺寸应等于内容边界
  it('trim 后尺寸等于内容边界', () => {
    const img = makeImageData(5, 5, (x, y) => {
      const inContent = x >= 1 && x <= 3 && y >= 2 && y <= 4
      return inContent ? [0, 0, 255, 255] : [0, 0, 0, 0]
    })
    const result = trimFrame(img)
    expect(result.data.width).toBe(3)
    expect(result.data.height).toBe(3)
    expect(result.bounds).toEqual({ x: 1, y: 2, w: 3, h: 3 })
    expect(result.offset).toEqual({ x: 1, y: 2 })
  })

  // trim 后的像素应与原图对应位置一致
  it('trim 后像素与原图对应位置一致', () => {
    const img = makeImageData(4, 4, (x, y) => {
      return x >= 1 && x <= 2 && y >= 1 && y <= 2 ? [100, 150, 200, 255] : [0, 0, 0, 0]
    })
    const result = trimFrame(img)
    // 结果应是 2x2，所有像素都是 [100,150,200,255]
    expect(result.data.width).toBe(2)
    expect(result.data.height).toBe(2)
    for (let i = 0; i < result.data.data.length; i += 4) {
      expect(result.data.data[i]).toBe(100)
      expect(result.data.data[i + 1]).toBe(150)
      expect(result.data.data[i + 2]).toBe(200)
      expect(result.data.data[i + 3]).toBe(255)
    }
  })

  // 全透明图 trim 返回 1x1 透明像素
  it('全透明图 trim 返回 1x1 透明像素', () => {
    const img = makeImageData(3, 3, () => [0, 0, 0, 0])
    const result = trimFrame(img)
    expect(result.data.width).toBe(1)
    expect(result.data.height).toBe(1)
    expect(result.data.data[3]).toBe(0)  // alpha=0
  })
})

describe('spriteBounds: trimAndAlignFrames', () => {
  // 两帧内容高度不同，bottom-center 应让它们的底部对齐到统一画布底部
  it('bottom-center 对齐使不同高度帧底部齐平', () => {
    // 帧 A：10x10，内容在顶部 2x2（脚底贴近底部需要反过来画；这里画底部 2x2）
    const frameA = makeImageData(10, 10, (x, y) => {
      return x >= 4 && x <= 5 && y >= 8 && y <= 9 ? [255, 0, 0, 255] : [0, 0, 0, 0]
    })
    // 帧 B：10x10，内容在中间偏上 2x2（ trim 后高度更小）
    const frameB = makeImageData(10, 10, (x, y) => {
      return x >= 4 && x <= 5 && y >= 6 && y <= 7 ? [0, 255, 0, 255] : [0, 0, 0, 0]
    })
    const aligned = trimAndAlignFrames([frameA, frameB], { align: 'bottom-center' })
    expect(aligned.length).toBe(2)
    expect(aligned[0].width).toBe(aligned[1].width)
    expect(aligned[0].height).toBe(aligned[1].height)

    const h = aligned[0].height
    // A 内容底部应在画布底部（y = h - 1）
    const aBottomY = findBottommostOpaqueY(aligned[0].data)
    expect(aBottomY).toBe(h - 1)
    // B 内容底部也应在画布底部
    const bBottomY = findBottommostOpaqueY(aligned[1].data)
    expect(bBottomY).toBe(h - 1)
  })

  // 居中对齐：内容应位于画布中心
  it('center 对齐使内容位于画布中心', () => {
    const frameA = makeImageData(10, 10, (x, y) => {
      return x >= 4 && x <= 5 && y >= 8 && y <= 9 ? [255, 0, 0, 255] : [0, 0, 0, 0]
    })
    const frameB = makeImageData(10, 10, (x, y) => {
      return x >= 4 && x <= 5 && y >= 6 && y <= 7 ? [0, 255, 0, 255] : [0, 0, 0, 0]
    })
    const aligned = trimAndAlignFrames([frameA, frameB], { align: 'center' })
    const h = aligned[0].height
    // 内容竖直中心应接近画布中心
    const centerY = findVerticalCenterY(aligned[0].data)
    expect(centerY).toBe(Math.round((h - 1) / 2))
  })

  // bottom 模式：脚底齐平（同 bottom-center 的 y），但宽度保留每帧自然宽度（不统一到 maxW）
  it('bottom 模式脚底齐平且保留各自宽度', () => {
    const frameA = makeImageData(10, 10, (x, y) => {
      return x >= 2 && x <= 7 && y >= 8 && y <= 9 ? [255, 0, 0, 255] : [0, 0, 0, 0]
    })
    const frameB = makeImageData(10, 10, (x, y) => {
      return x >= 4 && x <= 5 && y >= 6 && y <= 7 ? [0, 255, 0, 255] : [0, 0, 0, 0]
    })
    const aligned = trimAndAlignFrames([frameA, frameB], { align: 'bottom' })
    // 宽度各自保留自然宽度，不应被统一到最大宽度
    expect(aligned[0].width).toBe(6)
    expect(aligned[1].width).toBe(2)
    // 高度统一为 maxH，脚底齐平
    expect(aligned[0].height).toBe(aligned[1].height)
    const h = aligned[0].height
    expect(findBottommostOpaqueY(aligned[0].data)).toBe(h - 1)
    expect(findBottommostOpaqueY(aligned[1].data)).toBe(h - 1)
  })

  // useMainBody=false：保留半透明/稀疏内容（如武器光效帧），不做主体识别裁切
  it('useMainBody=false 保留半透明稀疏像素不被误删', () => {
    // 模拟武器光效帧：大部分是半透明像素（alpha=10~50），只有少量实心
    const glowFrame = makeImageData(20, 20, (x, y) => {
      if (x >= 8 && x <= 11 && y >= 15 && y <= 18) return [255, 200, 0, 255] // 实心主体
      if (x >= 2 && x <= 17 && y >= 14 && y <= 19) return [255, 255, 100, 30] // 半透明光效
      return [0, 0, 0, 0]
    })
    const aligned = trimAndAlignFrames([glowFrame], { align: 'bottom', useMainBody: false })
    // 宽度应包含半透明光效区域（2~17 = 16px），不会被腐蚀成窄条
    expect(aligned[0].width).toBeGreaterThanOrEqual(12) // 至少保留大部分光效宽度
    expect(aligned[0].height).toBeGreaterThanOrEqual(5)   // 高度也合理
  })
})

  // 辅助：找到最下方不透明像素的 y 坐标
function findBottommostOpaqueY(imgData: ImageData): number {
  const { width, height, data } = imgData
  for (let y = height - 1; y >= 0; y--) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 0) return y
    }
  }
  return -1
}

describe('spriteBounds: detectContentBounds strict threshold', () => {
  // alpha=10 的边缘在严格阈值（>=16）下不算内容，边界应收缩
  it('严格阈值忽略半透明边缘 (alpha=10)', () => {
    const img = makeImageData(6, 6, (x, y) => {
      const core = x >= 2 && x <= 3 && y >= 2 && y <= 3
      if (core) return [255, 0, 0, 255]
      // 外围一圈 alpha=10 的"抗锯齿"边缘
      const halo = x >= 1 && x <= 4 && y >= 1 && y <= 4
      if (halo) return [255, 0, 0, 10]
      return [0, 0, 0, 0]
    })
    // 非严格：把 alpha=10 也算内容 → 边界 1,1,4,4
    expect(detectContentBounds(img)).toEqual({ x: 1, y: 1, w: 4, h: 4 })
    // 严格：忽略 alpha=10 → 边界只剩核心 2,2,2,2
    expect(detectContentBoundsStrict(img)).toEqual({ x: 2, y: 2, w: 2, h: 2 })
  })
})

describe('spriteBounds: trimAndAlignFrames strict (最小留白)', () => {
  // 严格阈值下，半透明边缘被吃掉 → 单元格更紧凑
  it('严格阈值使单元格尺寸更紧凑', () => {
    const frame = makeImageData(20, 20, (x, y) => {
      const core = x >= 3 && x <= 16 && y >= 3 && y <= 16
      if (core) return [255, 0, 0, 255]
      const halo = x >= 2 && x <= 17 && y >= 2 && y <= 17
      if (halo) return [255, 0, 0, 10]
      return [0, 0, 0, 0]
    })
    const aligned = trimAndAlignFrames([frame], { align: 'bottom-center' })
    // 严格阈值 → 单元格 = 核心 14x14
    expect(aligned[0].width).toBe(14)
    expect(aligned[0].height).toBe(14)
  })
})

describe('spriteBounds: detectSpriteGrid', () => {
  // 构造 cols×rows 网格，帧之间留透明间隙
  function makeGrid(cols: number, rows: number, cell: number, gap: number) {
    const w = cols * cell + (cols - 1) * gap
    const h = rows * cell + (rows - 1) * gap
    return makeImageData(w, h, (x, y) => {
      // 判断落在哪个 cell 的内部
      const col = Math.floor(x / (cell + gap))
      const row = Math.floor(y / (cell + gap))
      const inGrid = x < cols * cell + (cols - 1) * gap && y < rows * cell + (rows - 1) * gap
      if (!inGrid) return [0, 0, 0, 0]
      const lx = x - col * (cell + gap)
      const ly = y - row * (cell + gap)
      if (lx < cell && ly < cell) return [255, 255, 255, 255]
      return [0, 0, 0, 0]
    })
  }

  it('透明间隙 3列×2行 → {3,2}', () => {
    const img = makeGrid(3, 2, 16, 4)
    expect(detectSpriteGrid(img)).toEqual({ cols: 3, rows: 2 })
  })

  it('透明间隙的单行 4列 → {4,1}', () => {
    const img = makeGrid(4, 1, 16, 4)
    expect(detectSpriteGrid(img)).toEqual({ cols: 4, rows: 1 })
  })

  it('无间隙的单张大图 → {1,1}', () => {
    const img = makeImageData(32, 32, () => [255, 255, 255, 255])
    expect(detectSpriteGrid(img)).toEqual({ cols: 1, rows: 1 })
  })
})

describe('spriteBounds: detectGapBoundaries', () => {
  it('不均匀行间距（适度）：检测出实际行边界', () => {
    // 3 列 × 2 行，列等宽，行间有大透明间隙且行高略有不同
    // 行高 22 vs 28 → cv≈0.12 < 0.15 阈值，应通过校验（极端不均才回退均匀）
    const img = makeImageData(90, 90, (x, y) => {
      const inCol = x % 30 < 20
      const inRow0 = y >= 10 && y < 32   // 高度 22
      const inRow1 = y >= 50 && y < 78   // 高度 28
      if (inCol && (inRow0 || inRow1)) return [255, 0, 0, 255]
      return [0, 0, 0, 0]
    })
    const b = detectGapBoundaries(img, 3, 2)
    expect(b.xs).not.toBeNull()
    expect(b.ys).not.toBeNull()
    // 边界取间隙中心：竖直间隙 20~30 → 25；50~60 → 55
    expect(b.xs).toEqual([0, 25, 55, 90])
    expect(b.ys![0]).toBe(0)
    expect(b.ys![2]).toBe(90)
    // 行间边界应落在 32~50 的间隙中（中心约 41）
    expect(b.ys![1]).toBeGreaterThan(32)
    expect(b.ys![1]).toBeLessThan(50)
  })

  it('列无清晰间隙时 xs 为 null，ys 仍检测', () => {
    // 4 列但帧在水平方向紧密相连（无竖直间隙），只有行间间隙清晰
    const img = makeImageData(80, 60, (_, y) => {
      const inRow = (y >= 5 && y < 20) || (y >= 35 && y < 55)
      if (inRow) return [255, 0, 0, 255]
      return [0, 0, 0, 0]
    })
    const b = detectGapBoundaries(img, 4, 2)
    // 没有可区分的竖直内部间隙
    expect(b.xs).toBeNull()
    // ys 仍能检测
    expect(b.ys).not.toBeNull()
    expect(b.ys!.length).toBe(3)
    expect(b.ys![0]).toBe(0)
    expect(b.ys![2]).toBe(60)
  })

  it('极端不均匀行列 → 校验不通过返回 null（回退均匀切分）', () => {
    // 模拟 artforge_export_sprite 式极端不均：列宽差异巨大（20 vs 100 px，比 5:1）
    // 行高也差异大（200 vs 80 px）。这种程度应被严格校验拦截。
    const W = 340, H = 560
    const img = makeImageData(W, H, (x, y) => {
      // 9 列极不均匀：[20, 20, 20, 100, 20, 20, 20, 100, 20] = 340
      const xb = [0, 20, 40, 60, 160, 180, 200, 220, 320, 340]
      const cw = [20, 20, 20, 100, 20, 20, 20, 100, 20]
      let inCol = false
      for (let c = 0; c < 9; c++) {
        if (x >= xb[c] && x < xb[c + 1] && x - xb[c] < cw[c] * 0.65) { inCol = true; break }
      }
      // 4 行极不均匀：[200, 140, 100, 80] → 缩放到 560 用比例
      const yb = [0, 185, 320, 420, 560]
      const rh = [185, 135, 100, 140]
      let inRow = false
      for (let r = 0; r < 4; r++) {
        if (y >= yb[r] && y < yb[r + 1] && y - yb[r] < rh[r] * 0.65) { inRow = true; break }
      }
      if (inCol && inRow) return [255, 0, 0, 255]
      return [0, 0, 0, 0]
    })
    const b = detectGapBoundaries(img, 9, 4)
    // 极端不均匀应被校验拦截 → 返回 null → 调用方回退均匀网格
    expect(b.xs).toBeNull()
    expect(b.ys).toBeNull()
  })
})

// 辅助：找到不透明像素竖直中心 y 坐标
function findVerticalCenterY(imgData: ImageData): number {
  const { width, data } = imgData
  let minY = Infinity, maxY = -Infinity
  for (let y = 0; y < imgData.height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 0) {
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (!isFinite(minY)) return -1
  return Math.round((minY + maxY) / 2)
}

describe('spriteBounds: findMainBodyBox（忽略抠图残留噪点）', () => {
  it('干净单块主体：返回与 alpha 包围盒一致的结果', () => {
    const img = makeImageData(40, 40, (x, y) => {
      return x >= 8 && x <= 31 && y >= 10 && y <= 33 ? [255, 0, 0, 255] : [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img)
    expect(box).toEqual({ x: 8, y: 10, w: 24, h: 24 })
  })

  it('主体 + 远处孤立小噪点：忽略噪点，只框选主体', () => {
    // 主体 24x24（面积 576），右上角一个 4x4 噪点（面积 16，约为 2.8% < 3% 阈值）
    const img = makeImageData(40, 40, (x, y) => {
      let a = 0
      if (x >= 8 && x <= 31 && y >= 10 && y <= 33) a = 255         // 主体
      if (x >= 2 && x <= 5 && y >= 2 && y <= 5) a = 255            // 孤立噪点
      return a ? [255, 0, 0, a] : [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img)
    // 噪点（x<=5）不应出现在主体包围盒内
    expect(box!.x).toBe(8)
    expect(box!.y).toBe(10)
    expect(box!.w).toBe(24)
    expect(box!.h).toBe(24)
  })

  it('半透明抗锯齿边缘（alpha=10）不算主体，被忽略', () => {
    const img = makeImageData(20, 20, (x, y) => {
      const core = x >= 3 && x <= 16 && y >= 3 && y <= 16
      if (core) return [255, 0, 0, 255]
      const halo = x >= 2 && x <= 17 && y >= 2 && y <= 17
      if (halo) return [255, 0, 0, 10]
      return [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img, { alphaThreshold: 16 })
    // 只框选核心 14x14，忽略 alpha=10 的 halo
    expect(box).toEqual({ x: 3, y: 3, w: 14, h: 14 })
  })

  it('多块主体（身体+武器）合并包围盒', () => {
    // 左块 6x10，右块 4x4，二者分离但都远大于噪点 → 都应保留，包围盒跨两块
    const img = makeImageData(40, 40, (x, y) => {
      const body = x >= 4 && x <= 9 && y >= 20 && y <= 29
      const weapon = x >= 30 && x <= 33 && y >= 5 && y <= 8
      if (body || weapon) return [255, 255, 255, 255]
      return [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img)
    // 包围盒应跨 body(4..9) 与 weapon(30..33)
    expect(box!.x).toBe(4)
    expect(box!.w).toBe(33 - 4 + 1)
    expect(box!.y).toBe(5)
    expect(box!.h).toBe(29 - 5 + 1)
  })

  it('腐蚀过滤 1px 宽的水平细线噪点（模拟截图中的横纹伪影）', () => {
    // 主体 12x12 在中央；三条 1px 高的水平横线贯穿全宽（模拟抠图残留扫描线）
    // 腐蚀 radius=1 会消除这些 1px 线（核内上下邻居不满足）
    const img = makeImageData(50, 50, (x, y) => {
      if (x >= 18 && x <= 29 && y >= 18 && y <= 29) return [255, 0, 0, 255] // 主体
      if (y === 5 || y === 25 || y === 45) return [200, 200, 200, 255]   // 横线噪点
      return [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img, { erodeRadius: 1 })
    // 横线应被腐蚀掉，只剩主体
    expect(box!.x).toBe(18)
    expect(box!.y).toBe(18)
    expect(box!.w).toBe(12)
    expect(box!.h).toBe(12)
  })

  it('密度过滤稀疏散点（大面积低密度噪点被丢弃）', () => {
    // 主体 10x10 实心块（密度 1.0）；另有一条对角细线：连通、面积 16（大于最小面积阈值，
    // 过不了面积过滤这关），但包围盒 16x16 → 密度仅 16/256 ≈ 0.06，必须靠密度过滤剔除。
    const img = makeImageData(60, 60, (x, y) => {
      if (x >= 25 && x <= 34 && y >= 25 && y <= 34) return [255, 0, 0, 255] // 主体 100px
      if (x === y && x >= 2 && x <= 17) return [255, 255, 255, 255]         // 稀疏对角噪点
      return [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img, { erodeRadius: 0, minDensity: 0.15 })
    // 对角线密度 0.06 < 0.15 应被过滤，只保留实心主体
    expect(box!.x).toBe(25)
    expect(box!.y).toBe(25)
    expect(box!.w).toBe(10)
    expect(box!.h).toBe(10)
  })

  it('全噪点无主体时回退到密度最高的组件', () => {
    // 只有两个稀疏横纹组件，没有实心主体
    const img = makeImageData(40, 30, (_x, y) => {
      if (y === 8) return [255, 255, 255, 255]  // 横纹 A
      if (y === 22) return [255, 255, 255, 255] // 横纹 B
      return [0, 0, 0, 0]
    })
    const box = findMainBodyBox(img)
    // 不应返回 null；回退到密度最高的组件（横纹密度=1/width ≈ 0.025 但它是唯一选项）
    expect(box).not.toBeNull()
    // 至少应该有结果（即使不完美，不应崩溃或返回 null）
    expect(box!.w).toBeGreaterThan(0)
    expect(box!.h).toBeGreaterThan(0)
  })
})
