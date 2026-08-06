// 导入 Vue Router 创建函数与页面组件
import { createRouter, createWebHistory, createWebHashHistory } from 'vue-router'
import LandingView from '../views/LandingView.vue'
import WorkspaceView from '../views/WorkspaceView.vue'

// 定义应用路由表
const routes = [
  // 首页（宣传页）
  { path: '/', name: 'landing', component: LandingView },
  // 工作台主页面
  { path: '/workspace', name: 'workspace', component: WorkspaceView },
  // 工作台子页面，screen 用于区分不同功能模块
  { path: '/workspace/:screen', name: 'workspace-screen', component: WorkspaceView },
]

// Electron 桌面端使用 hash 模式，避免 file:// 下 history 模式白屏；Web 端保持 history 模式
const isElectron = typeof window !== 'undefined' && !!(window as any).electronAPI?.isElectron
const router = createRouter({
  history: isElectron ? createWebHashHistory() : createWebHistory(import.meta.env.BASE_URL),
  routes,
})

export default router
