import { app, BrowserWindow, shell, globalShortcut, protocol, Tray, Menu, nativeImage, screen } from 'electron'
import path from 'path'
import fs from 'fs'
import { registerIpcHandlers, setMainWindow } from './ipc/handlers'
import { shutdownLanSync } from './ipc/lanSync'
import { mountInstalledPlugins } from './ipc/pluginInstall'
import { loadPluginAvailability } from './ipc/pluginAvailability'
import { installStorageProtocolDeps } from './ipc/storageProtocols'
import { mainTranslate, onMainLocaleChange } from './i18n'
import { attachEdgeSnap } from './edgeSnap'
import { initAudioFocus, disposeAudioFocus, attachAudioFocusWindow } from './audioFocus/service'
import { closeDatabase } from './ipc/database'
import { getLibrarySource, proxyRemoteAudio } from './ipc/librarySource'
import { installMainLogging, attachMainLogFile, closeMainLogging } from './logging'
import { registerLoggingIpc } from './ipc/logging'
import {
  CACHE_SCHEME,
  initMediaCache,
  registerMediaCacheIpc,
  serveCachedMedia,
} from './ipc/mediaCache'
import {
  REMOTE_SCHEME,
  parseRemoteAudioUrl,
  storagePluginOf,
  storageErrorStatus,
  guessAudioMime,
  decodeFileUrlToPath,
} from '@aurora/shared'

const isDev = !app.isPackaged

/**
 * 开发期渲染进程地址。默认 5173（`@aurora/app` 的 vite 端口），可用
 * `AURORA_DEV_SERVER_URL` 覆盖：本机 5173 常被别的项目占着，硬编码会让
 * `pnpm dev` 把 Electron 指到别人家的页面上（Electron 里看到的是另一个应用，
 * 且 preload 注入不生效，只有一片空白/报错）。
 */
const DEV_SERVER_URL = process.env.AURORA_DEV_SERVER_URL || 'http://localhost:5173'

// 统一应用名称：Linux 通知栏中 Chromium 内建 MPRIS 播放器的显示名取自应用名，
// 默认会显示包名 "@aurora/desktop"，这里改为可读的 "Aurora Music"
app.setName('Aurora Music')
// 改名后默认 userData 会变成 <appData>/Aurora Music，需固定回历史路径，
// 否则已有的曲库数据库、封面与歌词缓存（<userData>/aurora-music/）会丢失
app.setPath('userData', path.join(app.getPath('appData'), '@aurora', 'desktop'))

// 托盘：点击窗口关闭按钮时最小化到托盘继续播放，从托盘菜单可真正退出
let tray: Tray | null = null
// 托盘菜单指向的窗口：语言切换后要按它重建菜单，所以单独留一份引用
let trayWindow: BrowserWindow | null = null
let isQuitting = false

function getTrayIconPath(): string {
  // 打包后图标随 extraResources 复制到 resources 目录；开发时直接读源码目录
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(__dirname, '../resources/icon.png')
}

/**
 * 应用名（托盘提示与「退出」项共用）。
 *
 * 品牌名不翻译，两种语言同值；这里刻意经 `nav.brand.name` 取一次品牌名，
 * 让托盘与界面品牌区用同一条来源，将来改名时两边一起变。
 * 「Aurora」与固定后缀的组合放在字典里（`desktop.tray.appName` = `{brand} Music`），
 * 不在代码里拼字符串。
 */
function appDisplayName(): string {
  const t = mainTranslate()
  return t('desktop.tray.appName', { brand: t('nav.brand.name') })
}

/** 显示并聚焦窗口（托盘单击与托盘菜单共用同一语义） */
function focusMainWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/**
 * 构造托盘右键菜单。
 *
 * **必须在函数内构造**：菜单模板里的 label 是「构造那一刻」的语言快照，
 * 一旦提到模块级求值，语言就被冻结在加载时刻，之后切语言菜单不会变。
 */
function buildTrayMenu(win: BrowserWindow): Menu {
  const t = mainTranslate()
  return Menu.buildFromTemplate([
    {
      label: t('desktop.tray.show'),
      click: () => focusMainWindow(win),
    },
    { type: 'separator' },
    {
      label: t('desktop.tray.quit', { appName: appDisplayName() }),
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
}

/** 语言变化后刷新托盘：提示语与右键菜单都要按新语言重建 */
function refreshTray(): void {
  if (!tray || tray.isDestroyed() || !trayWindow) return
  tray.setToolTip(appDisplayName())
  tray.setContextMenu(buildTrayMenu(trayWindow))
}

function createTray(win: BrowserWindow) {
  try {
    const icon = nativeImage.createFromPath(getTrayIconPath())
    // macOS 菜单栏图标不随系统缩放：512px 源图直接塞进 Tray 会占满整条菜单栏，
    // 这里显式缩到 18px（菜单栏图标的标准视觉尺寸，Retina 由 Electron 自行出 @2x）。
    const trayIcon = process.platform === 'darwin' ? icon.resize({ width: 18, height: 18 }) : icon
    tray = new Tray(trayIcon.isEmpty() ? nativeImage.createEmpty() : trayIcon)
  } catch (err) {
    console.error('[Tray] 创建托盘失败:', err)
    return
  }
  trayWindow = win
  tray.setToolTip(appDisplayName())
  tray.setContextMenu(buildTrayMenu(win))
  tray.on('click', () => focusMainWindow(win))
}

// 主进程未捕获异常兜底：**已交给日志内核接管**。
// installMainLogging() 内部调用 `installErrorCapture('main')`，注册的就是这两个
// process 事件；此处刻意不再另外注册一遍 —— 两套并存的后果是同一次崩溃产生两条
// 记录（内核那条带堆栈，原来这条 console.error 又会被 captureConsole 记一遍），
// 排障时会被误读成「崩了两次」。控制台输出没有变少：captureConsole 默认 echo，
// 原来能看到的内容照旧能看到，只是额外落到了文件里。
// 位置：紧跟在 import 之后、其余启动逻辑之前完成装配，更早的启动期故障也抓得到。
installMainLogging()

// 注册安全的本地文件协议：替代 file://，避免 webSecurity 阻止渲染进程加载本地封面图
// 用法：cover-local://localhost/absolute/path/to/file.jpg
//
// aurora-remote 是网络存储媒体库的音频代理协议：
// 用法 aurora-remote://<sourceId>/<URL 编码的相对路径>
// 远端地址通常需要鉴权，而 <audio src> 无法携带自定义请求头，且把凭据拼进
// URL 会随 Track 落库；因此由主进程持有来源配置与口令并代为请求，顺带支持 Range。
// 具体协议由存储插件决定（开头的 storage/plugin 注册表），本文件不做形态判断。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cover-local',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
  {
    scheme: REMOTE_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
  {
    // 在线播放缓存：与 aurora-remote 同样的流式 + Range 语义，命中后播放走本地文件
    scheme: CACHE_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
])

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    // Windows 下 transparent:true + frame:false + backgroundColor:#00000000 组合
    // 在部分显卡驱动/DWM 环境下会导致窗口创建成功但完全不可见（进程在跑、无窗口）。
    // 改为非透明 + 不透明背景色，毛玻璃效果通过 CSS backdrop-filter 在渲染层实现。
    transparent: false,
    frame: false,
    // 与渲染层画布同源（globals.css 的 --fc-bg 深色档）：窗口底色比画布亮或暗
    // 都会在首帧与缩放露底时读成一道异色边
    backgroundColor: '#08090C',
    hasShadow: true,
    thickFrame: false,
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 保持渲染进程沙箱开启。preload.ts 只用 contextBridge + ipcRenderer（沙箱下均可用），
      // 不引用任何 node: 内置模块；所有文件读写都在主进程侧（fs:readDir / fs:readFile 等
      // ipcMain.handle）完成，不受渲染进程沙箱影响。
      // 实测 sandbox:true 下 electronAPI 的 33 个方法全部注入成功，getUserDataPath /
      // getAllTracks / readDir 等真实 IPC 调用均正常，零 SecurityError，60 FPS 无差异。
      sandbox: true,
      // 开发模式下关闭 webSecurity，允许 file:// 音频加载（Web Audio API 的 MediaElementSource 需要同源访问）
      // 生产模式打包后页面用 file:// 加载，与音频同源，无需关闭
      webSecurity: !isDev,
    },
    show: false,
  })

  setMainWindow(win)

  // ready-to-show 在某些情况下不触发（渲染进程卡住时窗口永远不显示）。
  // 加 1.5s 超时兜底强制显示，避免用户以为软件打不开。
  const showTimeout = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      win.show()
    }
  }, 1500)

  win.once('ready-to-show', () => {
    clearTimeout(showTimeout)
    win.show()
  })

  if (isDev) {
    win.loadURL(DEV_SERVER_URL)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    const htmlPath = path.join(__dirname, '../app-dist/index.html')
    win.loadFile(htmlPath)
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  win.on('maximize', () => {
    win.webContents.send('window:maximized', true)
  })
  win.on('unmaximize', () => {
    win.webContents.send('window:maximized', false)
  })

  // Linux 顶边吸附：无边框窗没有 WM 标题栏，拖到屏幕顶部不会触发 GNOME 的贴顶
  // （详见 edgeSnap.ts 顶部说明），这里在主进程侧补上同一语义
  attachEdgeSnap(win)

  // 关闭按钮 → 隐藏窗口到托盘继续播放，而不是直接退出
  // 只有从托盘菜单选择「退出」时才真正关闭（isQuitting=true）
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })

  return win
}

// ⚠️ 必须在 app.whenReady() 之前调用，否则不生效
//
// 【不要加 --disable-gpu】历史上曾用它规避「Wayland 下 GPU 进程 SIGSEGV (exit 139)」，
// 但 2026-09 实测证明那是误判：本机（AMD Renoir Vega APU + GNOME Wayland + Mesa 26.2.2）
// 硬件加速路径完全正常，反倒是 --disable-gpu / --no-sandbox 会诱发
// `GPU process launch failed: error_code=1002` → `FATAL: GPU process isn't usable`。
// 实测对照（electron 43.1.0，1280x800 真实窗口，app/dist）：
//   · 不加参数        → 渲染器 ANGLE (AMD, radeonsi renoir ACO)，gpu_compositing=enabled，
//                       首屏 215ms，60.5 FPS，jank 0%；重度 blur/backdrop-filter 压测 20s 得 1190 帧且零崩溃
//   · --disable-gpu   → 软渲染（WebGL 不可用），gpu_compositing=disabled_software，
//                       首屏 658ms，60.2 FPS，同压测仅 335 帧（慢 3.55 倍）
// 即：加了这个开关反而更慢，还平白引入 GPU 进程启动失败的风险。
// 保留 enable-features=VaapiVideoDecoder 用于视频硬解（实测对 GPU 进程无副作用）。
// 若将来在别的 AMD/驱动组合上真的复现 GPU 崩溃，请先确认是 GPU 进程崩溃而非启动失败，
// 再针对性回归，不要直接恢复 --disable-gpu。
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'VaapiVideoDecoder')
}

// 【为什么 Linux 必须固定走 X11 后端】
//
// 窗口是 frame:false 的无边框窗，边缘缩放由渲染层的 ResizeHandles 驱动：
// pointermove → computeBounds(edge, startBounds, dx, dy) → IPC window:setBounds。
// 「拖上边缘」要求 y 往外推、height 同步加大（见 ResizeHandle.tsx 的 n 分支），
// 「拖左边缘」同理要改 x —— 整条链路依赖**客户端能设置窗口位置**。
//
// Chromium 的 Wayland 后端里窗口位置由合成器决定，客户端设不了：setBounds 的
// x/y 分量被静默丢弃，只剩 width/height 生效。于是拖上边缘表现为「窗口原地向下长」
// ——用户看到的就是「从底部缩放」。
//
// 【为什么不能在这里 appendSwitch】
// ozone 平台在 Chromium 初始化前就由**进程命令行**定死，Node 层拿到 app 对象时已晚。
// 实测（electron 43.1.0 + GNOME Wayland，判据 workArea.y：32=X11/Xwayland、0=Wayland 原生）：
//   · 命令行 --ozone-platform=x11                          → workArea.y=32（生效）
//   · app.commandLine.appendSwitch('ozone-platform','x11') → workArea.y=0（无效）
//   · appendSwitch('ozone-platform-hint','x11')            → 同样无效
// 所以只能靠「启动入口注入命令行」：下面的 injectX11BackendOnLinux() 兜底重启，
// 同时打包侧把该参数写进 .desktop 的 Exec（resources/Aurora-Music.desktop）以减少一次重启。
//
// 【非 X11 后端的能力损失】仅限「合成器不参与窗口位置/边框决策」这一层；
// 窗口移动、最大化、托盘、通知、MPRIS 均不受影响。

/**
 * Linux：确保进程带 --ozone-platform=x11 启动（见上方注释）。
 *
 * 打包渠道（.desktop 的 Exec 已带该参数）走不到这里；这里兜底的是
 * `/usr/local/bin/aurora-music` 直接敲、桌面项被改过、或未重装旧包的场景。
 *
 * 判定用 XDG_SESSION_TYPE：只有 Wayland 会话才需要切后端（纯 X11 会话本来就是
 * 可控的）。不用 `screen.workArea.y` 判定——它依赖桌面环境是否把顶栏算作 workarea
 * inset，会随 DE 与「顶栏自动隐藏」而变，不适合做开关依据；只作日志旁证。
 * 也不用「setBounds 回读」判定——应用自身的窗口几何有缓存，同进程内回读会给出
 * 刚设进去的值，探测不出真实后端。
 *
 * ⚠️ 切换前必须先确认 Xwayland 真的可用：若强制 x11 后端但 DISPLAY 不通，
 *    Chromium 会以 `Missing X server or $DISPLAY` + `The platform failed to
 *    initialize.` 直接退出——应用**完全起不来**，比原来的「从底部缩放」严重得多。
 *    实测：无 DISPLAY 时注入 -> 进程数 0（启动失败）；有 DISPLAY 时注入 -> 正常。
 *
 * 不会反复重启：重启后的进程 argv 里已带 --ozone-platform，开头即 return。
 *
 * 重启前先把 isQuitting 置真，否则 createWindow 注册的 close 处理器会把窗口藏进托盘
 * 卡住退出，重启不会发生。
 */
function injectX11BackendOnLinux(): void {
  if (process.platform !== 'linux') return
  // 外部或上一轮已定后端：以命令行现状为准（排障用：--ozone-platform=wayland 可退回原生）
  if (process.argv.some((arg) => arg.startsWith('--ozone-platform'))) return
  // 非 Wayland 会话语义无需切换
  if (process.env.XDG_SESSION_TYPE !== 'wayland') return
  // Xwayland 不可达则不切换（否则应用直接起不来）
  if (!isXwaylandReachable()) {
    console.warn('[ozone] 未检测到可用的 X 显示（Xwayland），保持 Wayland 后端启动；' +
      '拖拽上/左边缘将表现为从底部/右侧缩放') // i18n-exempt: 开发者日志，不进界面
    return
  }

  const argv = process.argv.slice(1)
  app.once('ready', () => {
    try {
      const y = screen.getPrimaryDisplay().workArea.y
      console.log(`[ozone] Wayland 会话，切到 X11 后端以支持边缘缩放（workArea.y=${y}）；重启一次`)
      app.relaunch({ args: ['--ozone-platform=x11', ...argv] })
      // 必须置真，否则 close 处理器（隐藏到托盘）会拦住退出，重启不会发生
      isQuitting = true
      app.exit(0)
    } catch (err) {
      // 注入失败也要让应用继续跑：只是回到「拖上边缘表现为从底部缩放」的老行为
      console.error('[ozone] 切换到 X11 后端失败，继续以当前后端启动:', err)
    }
  })
}

/**
 * Xwayland 可达性：DISPLAY 有值且对应 socket 真实存在。
 * 只看环境变量不够——变量存在但 socket 已消失时，强制 x11 后端会让进程起不来。
 */
function isXwaylandReachable(): boolean {
  const display = process.env.DISPLAY
  if (!display) return false
  // DISPLAY 形态：[host]:<n>[.<screen>]。远端 host 不做本地 socket 校验
  const match = /^:(\d+)(?:\.\d+)?$/.exec(display)
  if (!match) return display.includes('/') ? false : true
  try {
    return fs.existsSync(`/tmp/.X11-unix/X${match[1]}`)
  } catch {
    return false
  }
}

injectX11BackendOnLinux()

// 单实例锁：用户重复点击图标时聚焦已有窗口，而不是启动新进程
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const wins = BrowserWindow.getAllWindows()
    if (wins.length > 0) {
      const w = wins[0]
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
    }
  })

  app.whenReady().then(() => {
    // 日志落盘：第一件事就把文件出口接上，原因有二。
    // 1) 出口要 `<userData>/logs`，而 app.getPath 只有 ready 之后才可用 ——
    //    必须在这里接，早于此的启动期记录由 logging 模块的内存缓冲兜住（见其顶部说明）；
    // 2) 下面协议注册与 IPC 装配失败都属于「用户只看到一个打不开的窗口」的故障，
    //    接在它们之前，这些失败才有落盘的去处。
    // attach 之后再注册日志 IPC：四个 handler 都要读文件出口，顺序反了会拿到空状态。
    attachMainLogFile()
    registerLoggingIpc()

    // 注册 cover-local 协议处理器：读取本地文件并返回，绕过 webSecurity 对 file:// 的限制
    // 用法：cover-local://localhost/absolute/path → 读取 /absolute/path
    protocol.handle('cover-local', async (request) => {
      try {
        const url = new URL(request.url)
        // 用 decodeFileUrlToPath 替代裸 decodeURIComponent(url.pathname)：健壮性加固。
        // 说明：正常链路上渲染层用 encodeURIComponent 逐段编码，`%` 会先变成 `%25`，
        // 所以旧写法不会抛错，这条改动不是修线上 404。它解决的是「外部构造/第三方
        // 传入的、含裸 `%` 的 URL」（如 `.../100%.mp3`）会让 decodeURIComponent 抛
        // URIError: URI malformed，被下方 catch 吞掉后静默 404 的问题；
        // decodeFileUrlToPath 逐段解码、单段失败时原样保留，不抛错。
        //
        // 注意必须传 url.pathname，不能传整条 request.url：该函数只识别 `file://`
        // 前缀，对 `cover-local://localhost/...` 会走「非 file:// 按普通路径处理」
        // 分支，把 scheme 与 host 当成路径段，得到
        // `/cover-local:/localhost/home/...` 这种错误文件路径（导致所有本地封面 404）。
        // pathname 以 `/` 开头，按普通路径处理会补回前导 `/`，语义正确。
        let filePath = decodeFileUrlToPath(url.pathname)
        // Windows：渲染层把盘符路径转成 /C:/... 形式传入（否则盘符会被 URL
        // 吞进 host/port 部分），这里去掉前导斜杠还原成真实文件路径
        if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(filePath)) {
          filePath = filePath.slice(1)
        }
        const ext = path.extname(filePath).toLowerCase()
        // 支持音频 Range 请求（html5 <audio> seek 需要）
        const stat = await fs.promises.stat(filePath)
        const range = request.headers.get('range')
        if (range) {
          const m = /bytes=(\d+)-(\d*)/.exec(range)
          if (m) {
            const start = parseInt(m[1])
            const end = m[2] ? parseInt(m[2]) : stat.size - 1
            const chunkSize = end - start + 1
            const stream = fs.createReadStream(filePath, { start, end })
            const chunks: Buffer[] = []
            for await (const chunk of stream) chunks.push(chunk as Buffer)
            const buffer = Buffer.concat(chunks)
            const ext = path.extname(filePath).toLowerCase()
            const mimeMap: Record<string, string> = {
              '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
              '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
              '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.wma': 'audio/x-ms-wma', '.opus': 'audio/ogg',
            }
            const mime = mimeMap[ext] || 'application/octet-stream'
            return new Response(buffer, {
              status: 206,
              headers: {
                'Content-Type': mime,
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Content-Length': String(chunkSize),
                'Accept-Ranges': 'bytes',
                'Access-Control-Allow-Origin': '*',
              },
            })
          }
        }
        const buf = await fs.promises.readFile(filePath)
        const mimeMap2: Record<string, string> = {
          '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
          '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.wma': 'audio/x-ms-wma', '.opus': 'audio/ogg',
        }
        const mime2 = mimeMap2[ext] || 'application/octet-stream'
        return new Response(buf, { headers: { 'Content-Type': mime2, 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' } })
      } catch (err) {
        console.error('[cover-local] 读取失败:', err)
        return new Response('', { status: 404 })
      }
    })

    // 网络存储音频代理：按 sourceId 找到来源配置，交给对应的存储插件转发到远端，
    // 并把 Range 请求与 206 响应原样透传（html5 <audio> 的 seek 依赖它）。
    // 口令只在主进程内注入，渲染层拿到的永远是 aurora-remote://<sourceId>/...
    //
    // 形态判断为零：这里只查「这条来源由哪个插件执行」，没有 `kind === 'xxx'`。
    protocol.handle(REMOTE_SCHEME, async (request) => {
      const parsed = parseRemoteAudioUrl(request.url)
      if (!parsed) return new Response('', { status: 400 })

      const cfg = getLibrarySource(parsed.sourceId)
      const plugin = cfg ? storagePluginOf(cfg) : undefined
      if (!cfg || !plugin) {
        // 来源配置尚未同步（例如刚启动、渲染层还在 rehydrate）、已被删除，
        // 或该来源声明的插件未注册 —— 都是「没有可用实现」，对外统一 404
        return new Response('', { status: 404 })
      }

      const range = request.headers.get('range') || undefined

      try {
        // 「取 upstream」这一步整体交给 librarySource：插件选择、口令注入、
        // openStream 优先 / openRange 回落都在那一处，本文件不出现协议细节。
        const upstream = await proxyRemoteAudio(cfg, plugin, parsed.path, range)
        const out = new Headers()
        const passthrough: Array<[string, string | null]> = [
          ['Content-Type', upstream.headers.get('content-type')],
          ['Content-Length', upstream.headers.get('content-length')],
          ['Content-Range', upstream.headers.get('content-range')],
          ['Accept-Ranges', upstream.headers.get('accept-ranges')],
          ['Last-Modified', upstream.headers.get('last-modified')],
        ]
        for (const [k, v] of passthrough) if (v) out.set(k, v)
        if (!out.has('Content-Type')) {
          out.set('Content-Type', guessAudioMime(parsed.path) || 'application/octet-stream')
        }
        // 服务器不支持 Range 时补齐 Accept-Ranges，避免播放器误判可 seek
        if (!out.has('Accept-Ranges')) out.set('Accept-Ranges', 'bytes')
        // 与 cover-local 一致：允许渲染层在需要时以 fetch/XHR 方式读取
        out.set('Access-Control-Allow-Origin', '*')

        return new Response(upstream.body, { status: upstream.status, headers: out })
      } catch (err) {
        // 结构判定，不依赖具体错误类（插件化后 `instanceof WebdavError` 等于又一处形态判断）
        const status = storageErrorStatus(err) ?? 502
        console.error('[aurora-remote] 代理请求失败:', parsed.path, (err as Error).message)
        return new Response('', { status })
      }
    })

    // 媒体缓存协议：aurora-cache://<pool>/<file> → 读本地缓存文件
    protocol.handle(CACHE_SCHEME, (request) => serveCachedMedia(request))

    // 顺序有讲究：缓存索引要落在曲库之上——启动收敛（超限驱逐）会把被清掉的
    // 封面路径回填进曲库，所以先起 IPC（内部初始化数据库并注册缓存回调）再初始化缓存
    registerIpcHandlers()
    // 插件启停状态：必须早于插件挂载 —— 挂载会注册实现，而"这个插件被用户停用了"
    // 是执行门禁的输入。晚一步会让停用的插件在本次启动的头几秒照常工作，
    // 表现为"停用了但还能搜到歌"，用户只能靠重启才能确认设置生效。
    loadPluginAvailability()
    // 已安装插件挂载：必须早于 createWindow —— 渲染层首帧就会问插件目录，
    // 迟了用户会看到"刚装的插件不存在"、过一会儿又自己冒出来。
    // **本调用绝不抛错**（内部逐层隔离 + 最后一道 try），插件坏了不影响启动；
    // 返回的启动报告由 registerPluginInstallIpc 的 `plugin:startup` 通道交给渲染层提示。
    mountInstalledPlugins()
    // 存储协议依赖注入（SFTP / SMB）。
    // 这两个包（ssh2 / @marsaud/smb2）刻意**只装在桌面端**：它们需要原始 TCP，
    // 而渲染层是 nodeIntegration:false。shared 侧用注入接口，不声明依赖。
    installStorageProtocolDeps()
    registerMediaCacheIpc()
    initMediaCache()
    const win = createWindow()
    createTray(win)
    // 音频焦点（与其他播放器互斥）：开关状态由渲染层（设置页）持有并推给主进程，
    // 这里只把服务挂到主窗口——「让位 / 续播」命令要下发给同一个窗口
    initAudioFocus(win)
    // 渲染层确定语言后会经 i18n:set-locale 同步过来（用户可能选了「跟随系统」或指定语言，
    // 只有渲染层知道最终结果）。托盘提示与右键菜单是「构造期固化成快照」的元素，必须在
    // 语言变化时重建；其余元素（原生对话框、通知）每次取文案时自然跟随，无需订阅。
    onMainLocaleChange(() => refreshTray())

    if (process.platform === 'linux') {
      // Linux 上通过 MPRIS 协议（DBus）响应媒体键
      // TODO: mpris-service 依赖的原生模块在 Electron 中可能不兼容，暂时禁用
      // initMpris(win)
      console.log('[MPRIS] Disabled temporarily')
    } else {
      // Windows/macOS 上通过 globalShortcut 注册媒体键
      const shortcuts = [
        { key: 'MediaPlayPause', action: 'toggle-play' },
        { key: 'MediaNextTrack', action: 'next' },
        { key: 'MediaPreviousTrack', action: 'previous' },
        { key: 'MediaStop', action: 'stop' },
      ]
      shortcuts.forEach(({ key, action }) => {
        const success = globalShortcut.register(key, () => {
          win?.webContents.send('media-control', action)
        })
        console.log(`[GlobalShortcut] Registered ${key}: ${success ? 'SUCCESS' : 'FAILED'}`)
      })
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const win = createWindow()
      // macOS：关窗不退出应用，重新打开会建新窗口。音频焦点服务仍持有旧引用，
      // 不换窗口的话让位/续播命令会被静默丢弃（开关看起来正常，实际不生效）
      attachAudioFocusWindow(win)
    } else {
      // 已有窗口（托盘唤回等）：确保服务指向当前窗口，防止引用陈旧
      const [win] = BrowserWindow.getAllWindows()
      if (win) attachAudioFocusWindow(win)
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  // 退出清理：注销全局快捷键、销毁托盘、关闭数据库（确保 WAL 落盘）
  // 任何退出路径（托盘菜单、系统注销、Ctrl+C 之外的信号）都置 isQuitting，
  // 保证窗口 close 拦截不再阻止窗口销毁
  app.on('before-quit', () => {
    isQuitting = true
    tray?.destroy()
    tray = null
    globalShortcut.unregisterAll()
    // 音频焦点先于其它清理：它要把被我们暂停的外部播放器还回去，
    // 越晚做越可能因为窗口/D-Bus 已经拆掉而还不上
    disposeAudioFocus()
    // 局域网同步：关 HTTP 服务、关 UDP socket、清定时器。
    // 服务默认关闭，只有用户显式开启过才真的在跑；这里无条件调（幂等），
    // 且不 await —— 关连接已先 closeAllConnections，不拖住退出，端口由 OS 兜底回收。
    shutdownLanSync()
    // 日志先关（写一条 closed 标记），再关数据库：数据库关闭失败会被记录到日志里，
    // 反过来就丢在退出路径上了。closeMainLogging 本身不做 I/O ——
    // 所有写入都是同步 appendFileSync，数据在函数返回时已交给内核，
    // 留着这个调用只是给「将来改成批量/异步写」留一个明确的挂点。
    closeMainLogging()
    closeDatabase()
  })
}
