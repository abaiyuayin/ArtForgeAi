// 视频转音频 -> 音频处理：跨页面传递音频文件
// 模块级响应式引用，SPA 内切换 tab（非路由）时状态不丢失
import { ref } from 'vue'

export interface BridgeAudio {
  file: File
}

// 待转入音频处理页的音频列表（消费后清空）
export const pendingAudios = ref<BridgeAudio[]>([])

// 将一条音频加入待转入队列
export function pushPendingAudio(file: File) {
  pendingAudios.value.push({ file })
}

// 取出并清空待转入队列，返回 File 列表（供 handleFilesUpload 消费）
export function consumePendingAudios(): File[] {
  const files = pendingAudios.value.map(p => p.file)
  pendingAudios.value = []
  return files
}
