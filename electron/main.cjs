// ArtForgeAI Electron 主进程 - CommonJS 版本
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');

// 获取应用基础路径（兼容 asar 和开发环境）
function getAppPaths() {
  // process.argv[1] 在打包后指向 exe 路径
  // 在 asar 中，__dirname 会指向 app.asar 内的 electron/ 目录
  let basePath;
  try {
    basePath = __dirname;
  } catch (e) {
    basePath = path.dirname(process.argv[1]);
  }

  // 检测是否在 asar 环境中
  const isAsar = basePath.includes('app.asar');

  if (isAsar) {
    // 在 asar 中: basePath = .../resources/app.asar/electron
    const electronDir = basePath;
    const appDir = path.dirname(electronDir); // .../resources/app.asar
    return {
      electron: electronDir,
      app: appDir,
      dist: path.join(appDir, 'dist'),
      isAsar: true
    };
  } else {
    // 开发环境: basePath = .../artforgeai-web/electron
    const electronDir = basePath;
    const appDir = path.dirname(electronDir);
    return {
      electron: electronDir,
      app: appDir,
      dist: path.join(appDir, 'dist'),
      isAsar: false
    };
  }
}

const paths = getAppPaths();

// 关键文件路径
const indexHtmlPath = path.join(paths.dist, 'index.html');
const preloadPath = path.join(paths.electron, 'preload.cjs');
const iconPath = path.join(paths.electron, 'build', 'icon.ico');

// 检查图标是否存在
function iconExists() {
  try {
    return fs.existsSync(iconPath);
  } catch {
    return false;
  }
}

// 允许 WebGL/WebGPU 软件回退，保证 AI 功能可用
app.commandLine.appendSwitch('enable-unsafe-swiftshader');

// 中文应用菜单
function createAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '新建窗口',
          accelerator: 'CmdOrCtrl+N',
          click: () => createWindow()
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'Alt+F4',
          click: () => app.quit()
        }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', role: 'undo' },
        { label: '重做', accelerator: 'CmdOrCtrl+Shift+Z', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', accelerator: 'CmdOrCtrl+X', role: 'cut' },
        { label: '复制', accelerator: 'CmdOrCtrl+C', role: 'copy' },
        { label: '粘贴', accelerator: 'CmdOrCtrl+V', role: 'paste' },
        { label: '全选', accelerator: 'CmdOrCtrl+A', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        {
          label: '重新加载',
          accelerator: 'CmdOrCtrl+R',
          click: (_, focusedWindow) => {
            if (focusedWindow) focusedWindow.reload();
          }
        },
        {
          label: '切换开发者工具',
          accelerator: 'F12',
          click: (_, focusedWindow) => {
            if (focusedWindow) focusedWindow.webContents.toggleDevTools();
          }
        },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '画布',
      submenu: [
        {
          label: '适合窗口',
          accelerator: 'Ctrl+0',
          click: (_, focusedWindow) => {
            if (focusedWindow) focusedWindow.webContents.send('canvas-fit');
          }
        },
        {
          label: '放大画布',
          accelerator: 'Ctrl++',
          click: (_, focusedWindow) => {
            if (focusedWindow) focusedWindow.webContents.send('canvas-zoom-in');
          }
        },
        {
          label: '缩小画布',
          accelerator: 'Ctrl+-',
          click: (_, focusedWindow) => {
            if (focusedWindow) focusedWindow.webContents.send('canvas-zoom-out');
          }
        }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 ArtForgeAI',
          click: () => {
            dialog.showMessageBoxSync({
              type: 'info',
              title: '关于 ArtForgeAI',
              message: 'ArtForgeAI v0.6.0',
              detail: '一站式精灵图与序列帧处理工具\n\n内置抠图、裁剪、对齐、去空白等功能\n支持 AI 图像生成与风格迁移\n\nhttps://github.com/abaiyuayin/ArtForgeAi',
              buttons: ['确定'],
              noLink: true
            });
          }
        },
        { type: 'separator' },
        {
          label: '查看文档',
          click: () => {
            shell.openExternal('https://github.com/abaiyuayin/ArtForgeAi');
          }
        },
        {
          label: '加入QQ群',
          click: () => {
            shell.openExternal('https://qm.qq.com/q/701779331');
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  const hasIcon = iconExists();
  
  const winOptions = {
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    title: 'ArtForgeAI · 精灵图工坊',
    backgroundColor: '#0f1115',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  };

  // 仅当图标存在时设置
  if (hasIcon) {
    winOptions.icon = iconPath;
  }

  const win = new BrowserWindow(winOptions);

  // 拦截所有新窗口请求（如页面里的 a[target="_blank"] 外链），改用系统默认浏览器打开，
  // 避免用内置窗口加载外部网站。应用内路由（相对路径 / hash）不受影响。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url)
      return { action: 'deny' }
    }
    // 非 http(s) 的（如 mailto: 等）放行交由系统处理
    return { action: 'allow' }
  });

  // 加载页面
  win.loadFile(indexHtmlPath).then(() => {
    console.log('页面加载成功:', indexHtmlPath);
  }).catch((err) => {
    console.error('页面加载失败:', err);
    // 显示错误页面
    win.loadURL(
      'data:text/html;charset=utf-8,' +
      encodeURIComponent(
        '<div style="padding:40px;font-family:sans-serif;">' +
        '<h1 style="color:#f00;">页面加载失败</h1>' +
        '<p style="color:#aaa;word-break:break-all;">' + String(err) + '</p>' +
        '<p style="color:#888;margin-top:20px;">请检查 dist/index.html 是否存在</p>' +
        '</div>'
      )
    );
  });

  // 监听加载失败
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('did-fail-load:', errorCode, errorDescription);
  });
}

// 应用就绪后创建窗口
app.whenReady().then(() => {
  createAppMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});