// preload.cjs - 向渲染进程暴露最小标识
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
});