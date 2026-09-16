import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { realpathSync } from 'node:fs'

// Windows 符号链接兼容：
// 本工作区的 `...\AppData\Roaming\TRAE SOLO CN` 是指向 `D:\30684\AppData\Roaming\TRAE SOLO CN`
// 的目录链接。Vite 会 realpath 成 D: 盘路径，若 fs.allow 未覆盖，模块解析会失败：
//   Error: Cannot find module '/@fs/D:/30684/.../src/utils/xxx.test.ts'
// 因此把「逻辑路径」和「真实路径」同时加入 allow，并关闭 strict。
const root = process.cwd()
const realRoot = (() => {
  try {
    return realpathSync(root)
  } catch {
    return root
  }
})()

// Vitest 配置：使用 jsdom 环境并继承 Vite 插件
export default defineConfig({
  plugins: [vue()],
  server: {
    fs: {
      strict: false,
      allow: [root, realRoot],
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
})
