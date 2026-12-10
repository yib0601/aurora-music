import React, { useEffect, useCallback, useState, useRef } from 'react'
import { ShieldAlert } from 'lucide-react'
import { Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom'
import { App as CapApp } from '@capacitor/app'
import { TitleBar, hasDesktopTitleBar } from '@/components/layout/TitleBar'
import { ResizeHandles } from '@/components/layout/ResizeHandle'
import { MobileNav } from '@/components/layout/MobileNav'
import { MobileNowPlaying } from '@/components/player/MobileNowPlaying'
import { Sidebar } from '@/components/layout/Sidebar'
import { PlayerBar } from '@/components/player/PlayerBar'
import { QueueView } from '@/components/player/QueueView'
import { GlassSvgFilter } from '@/components/common/GlassSvgFilter'
import { SearchEntry } from '@/components/common/SearchEntry'
import { ToastHost, toast, dismissToast } from '@/components/common/Toast'
import { LanPairDialogHost } from '@/components/plugin/LanPairDialogHost'
import { RemoveTrackConfirmHost } from '@/components/common/TrackLibraryActions'
import { EncryptedAudioDialog } from '@/components/EncryptedAudioDialog'
import { describeStartupFailures, loadPluginStartupReport } from '@/components/common/pluginManage'
import { LibraryPage } from '@/pages/LibraryPage'
import { MusicHallPage } from '@/pages/MusicHallPage'
import { MusicHallDetailPage } from '@/pages/MusicHallDetailPage'
import { LikedPage } from '@/pages/LikedPage'
import { RecentPage } from '@/pages/RecentPage'
import { SettingsPage } from '@/pages/SettingsPage'
import { PlaylistPage } from '@/pages/PlaylistPage'
import { SongDetailPage } from '@/pages/SongDetailPage'
import { LyricsView } from '@/components/lyrics/LyricsView'
import { usePlayerStore, reconcileNativePlayback } from '@/stores/playerStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { initAudioAnalyser, stopPlayback } from '@/services/audio.service'
import { initPlaylistSync } from '@/services/playlistSync.service'
import { isNativePlayerAvailable, nativeUpdateArtwork } from '@/services/mediaSession'
import {
  checkMediaPermissions,
  requestMediaPermissions,
  openAllFilesAccessSettings,
} from '@/services/permission'
import { useThemeColor } from '@/hooks/useThemeColor'
import { useViewportMatch } from '@/hooks/useViewportMatch'
import { useContainerWidth } from '@/hooks/useContainerWidth'
import { resolveShellMode, LARGE_SCREEN_QUERY, WIDE_SHELL_MIN_WIDTH } from '@/lib/shellMode'
import { syncSystemBars } from '@/services/systemBars'
import { platform, setFolderPickerHandler } from '@/services/platform'
import { CoverImage } from '@/components/common/CoverImage'
import { MobileFolderPicker } from '@/components/MobileFolderPicker'
import { UpdateBanner } from '@/components/UpdateBanner'
import { SearchOverlay } from '@/components/SearchOverlay'
import { useUIStore } from '@/stores/uiStore'
import { UpdateDownloadDialog } from '@/components/UpdateDownloadDialog'
import {
  checkForUpdate,
  shouldShowStartupBanner,
  markStartupBannerShown,
  type UpdateInfo,
} from '@/services/update.service'
import { cn, isMobile, isMobileUI } from '@/lib/utils'
import { useOpenSongDetail } from '@/lib/navigation'
import { useHallAvailable } from '@/hooks/useHallAvailability'
import { homeRoute, isHallRoute, KEEP_ALIVE_ROUTE, ROUTES, ROUTE_PATHS, isRoute } from '@/lib/routes'
import { useT, appTranslate } from '@/i18n'
import type { Track, FolderPickerOptions, EncryptedAudioFile } from '@/types'

// 启动扫描守卫：StrictMode 开发模式下 effect 会双挂载，保证只触发一次扫描
let initialScanTriggered = false

/**
 * 启动插件异常提示是否已发过。
 *
 * 与 `initialScanTriggered` 同一用途：StrictMode 下 effect 会双挂载，
 * 不加模块级闸门就会出现两条一模一样的提示。
 */
let pluginStartupWarned = false

/**
 * 顶栏工具带「左入口 + 右更新胶囊」并排所需的最小内联宽度（px）。
 * 组成：入口 320（它的上限，实际宽度自适应，见 TOP_SEARCH_*）+ 两端间距 16
 * + 更新胶囊约 250 ≈ 586，取 640 留出余量。
 * 带子内联宽度实测（浏览器预览；它只由侧栏 / 右瓷砖 / 内容列限宽决定，与是否 Electron 外壳无关）：
 * 视口 1200 → 976，视口 700 → 476，视口 ≥1600 被内容列的 max-w-[1200px] 截住。
 */
const TOP_BAND_MIN_INLINE = 640

/**
 * 顶栏搜索入口的宽度自适应参数：入口宽度 = `clamp(MIN, 带子实测宽度 × RATIO, MAX)`。
 *
 * 取 0.5 / 560 的理由是**构图**而不是控件规格：入口独占带子左半，右半留给更新胶囊，
 * 中间那条留白是刻意的分隔。老取值（0.26 / 320）在 688px 的带子里只画出一个 264px
 * 的小胶囊，左边与大标题同轴、右边空出 400px 还多 —— 读起来是「一个孤零零的小框
 * 飘在标题左上角」，而不是「一条能打字的搜索栏」。搜索是全局主入口，占半条带子
 * 才立得住。
 * - 上限 640：带子最宽 1200 时按 0.5 算出 600，再宽就要与右端的更新胶囊挤在一起
 *   （两端各 600 = 整条带子，中间的刻意留白被吃掉）
 * - 下限 264 是**占位文案 + 键帽完整显示**所需的最小宽度：中文那串
 *   「搜索歌曲、歌手、专辑」（14.5px 约 145px）+ 图标 17 + 两处间距 10 + 左右内边距
 *   30 + 边框 2 ≈ 204，右端键帽（约 44px）与它和文案之间的间距再要 20 → 约 268。
 *   再往下压就只能裁文案（英文文案更长，label 的 ellipsis 会在窄档替它收尾）
 * - 手机档（<640px）仍由 globals.css 的媒体查询收成图标钮，与本参数无关
 * 判据一律用**带子实测宽度**，不用视口宽度 —— 理由同 TOP_BAND_MIN_INLINE：
 * 带子被侧栏 / 右侧瓷砖 / 内容列 max-w-[1200px] 三重约束，与视口宽度不成正比
 * （实测：视口 1200 → 带子 688，视口 1600 → 带子 1088）。
 */
const TOP_SEARCH_MAX_W = 640
const TOP_SEARCH_MIN_W = 264
const TOP_SEARCH_BAND_RATIO = 0.5

/**
 * 顶栏入口在**窗口右半**要留出的宽度（px）：窗口控制区 + 更新胶囊 + 两者间距。
 * 实测（1200..1920 各档恒定 415，因为窗口按钮与胶囊都是定宽资产）：trailing 插槽
 * 左缘 = 窗口右缘 - 415。
 *
 * 入口是绝对定位浮层（`z-[60]`，与窗口控制按钮同处 y=12..56 那条带子），它不会
 * 被布局挤开——带子右端是 TitleBar 的 `trailing` 插槽，那个 265px 宽的区域与入口
 * 的 z 层完全重叠。所以「半条带子」必须再减去右端占用，否则窄窗口里入口会**压在
 * 更新胶囊和关闭按钮上**（实测 700px 窗口：入口 240..504，trailing 285..550，
 * 两者叠了 219px，关闭按钮点不到）。
 *
 * 为什么用「窗口宽度 - 侧栏 - 右端占用」而不是带子宽度：带子本身被
 * `max-w-[1200px]` 居中约束，窗口越宽它两侧留白越多；而右端占用是贴着窗口右缘的，
 * 与带子的居中留白无关。实测窗口 900 时带子已居中留白 100px，用带子宽度算仍会误判。
 */
const TOP_SEARCH_RIGHT_RESERVE = 415

// 扫描增量入库的批量阈值：攒满 SCAN_BATCH_SIZE 首、或距首次入队超过 SCAN_FLUSH_MS 毫秒，
// 才写一次 store。逐首写入意味着「N 首歌 = N 次整表重渲染」，是歌曲多时卡顿的主因。
const SCAN_BATCH_SIZE = 80
const SCAN_FLUSH_MS = 300
let pendingScanned: Track[] = []
let scanFlushTimer: ReturnType<typeof setTimeout> | null = null

/** 把攒下的扫描结果一次性写入曲库（addTracks 按 id 去重，重复扫描无副作用） */
function flushScannedTracks() {
  if (scanFlushTimer) {
    clearTimeout(scanFlushTimer)
    scanFlushTimer = null
  }
  if (pendingScanned.length === 0) return
  const batch = pendingScanned
  pendingScanned = []
  useLibraryStore.getState().addTracks(batch)
}

/**
 * Apple Liquid Glass AppLayout
 * - 内容区保持纯净（白底/纸面/近黑瓷砖，靠颜色微差分隔）
 * - 浮层 chrome（TitleBar / Sidebar / PlayerBar / QueueView）使用 Liquid Glass 材质
 * - 根容器加 ambient-backdrop：渲染封面提取色的柔光斑，让玻璃有内容可折射
 * - 封面右侧栏作为产品展示瓷砖，封面图带唯一 product-shadow
 */
function AppLayout() {
  const t = useT()
  const navigate = useNavigate()
  const location = useLocation()
  // 右瓷砖封面入口：已在详情页时不重复 push 同路径
  const openSongDetail = useOpenSongDetail()
  // 移动端全屏 Now Playing 视图：开关放全局 store，播放条与歌曲封面点击共用同一入口
  const nowPlayingOpen = usePlaylistStore((s) => s.mobileNowPlayingOpen)
  const setMobileNowPlaying = usePlaylistStore((s) => s.setMobileNowPlaying)
  // 移动端外壳布局：支持 ?ui=mobile|desktop 强制预览（见 lib/utils 的 isMobileUI）
  const mobile = isMobileUI()
  // 平台能力判定必须走真实平台：`?ui=` 只是排版预览开关，若拿它当门，
  // 真机带 `?ui=desktop` 会让文件夹选择器、resume 权限对账、Android 返回键
  // 三处监听全部不注册（pickFolder 退化成 window.prompt，返回键直接退出应用）
  const nativeMobile = isMobile()
  // 外壳结构分档：侧栏与右侧封面瓷砖都是**固定宽度列**，塞不进手机视口，
  // 所以「用固定侧栏还是抽屉」的判据是屏幕尺寸，不是平台名。
  // 车机（10 寸竖屏常见 1280×800 / 800×1280 像素）Capacitor 报 mobile，
  // 但横竖都比手机大得多：旧实现里顶部汉堡栏被自己的 `md:hidden` 吃掉、
  // 固定侧栏又被 `!mobile` 挡掉，两者同时消失 → 车机上导航入口归零。
  // 判据与阈值收敛到 lib/shellMode（宽 ≥1024 或宽高都 ≥520 即大屏）。
  const largeScreen = useViewportMatch(LARGE_SCREEN_QUERY)
  // 右侧封面瓷砖的**渲染条件**（`hidden lg:block`）：与下面 aside 的 class 同一个
  // 1024px 阈值（WIDE_SHELL_MIN_WIDTH 的注释写明二者同档）。瓷砖在窄视口里
  // 只是 `display:none`、组件仍挂载，用它给歌词的 active 门控补上「这一份没在画」。
  const asideVisible = useViewportMatch(`(min-width: ${WIDE_SHELL_MIN_WIDTH}px)`)
  const shellMode = resolveShellMode({ mobile, largeScreen })
  const shellWide = shellMode === 'wide'
  const showMobileNav = mobile && !shellWide

  // 宽档不渲染 MobileNav：若在窄档打开抽屉后转宽档（车机横竖屏旋转、平板转屏），
  // uiStore 里的 mobileDrawerOpen 会残留为 true，App 的返回键分支④会白吞一次返回键
  // （抽屉已经没了，用户看到的是"按了没反应"）。结构分档一变就强制收起。
  useEffect(() => {
    if (!showMobileNav) useUIStore.getState().setMobileDrawerOpen(false)
  }, [showMobileNav])
  // 桌面外壳标题栏是否真的会渲染（与 TitleBar 内部判定同源）：
  // 内容列的顶部留白（--titleband-h）必须跟着它走，否则没有标题栏时会凭空多出那段空白
  const hasTitleBar = hasDesktopTitleBar()
  // 窗口顶部是否有一条浮层带（不占文档流，内容列需按 --titleband-h 补偿）。
  // 判据必须唯一：桌面是窗口标题栏占着这条带；无 Electron 窗口控制的宽档
  // （浏览器预览 / 车机横屏 / 平板横屏）由内容列自己渲染一行顶栏搜索占着它。
  // 手机窄档走 MobileNav 的常规流顶栏，不需要补偿。
  const hasFloatingTopBar = hasTitleBar || !showMobileNav
  // 歌曲详情页为沉浸式视图：隐藏左侧导航栏与右侧 Now Playing 瓷砖，避免与详情内容重叠
  const isSongDetail = isRoute(ROUTE_PATHS.songDetail, location.pathname)

  // 全局搜索浮层：入口由 App 层统一装配（见下方两处），这里只负责浮层本体与
  // ⌘/Ctrl+K 快捷键，保证任意页面唤起都可见。
  // 设置页是配置页：不注入入口，快捷键一并屏蔽。
  const searchOpen = useUIStore((s) => s.searchOpen)
  const setSearchOpen = useUIStore((s) => s.setSearchOpen)
  const isSettings = isRoute(ROUTES.settings, location.pathname)
  // 搜索入口两副形态，互斥渲染（同一个组件、同一份浮层，只是落点与宽度不同）：
  // - 宽档：顶栏工具带左端（下方 JSX），高度固定 44、宽度随带子自适应（见 TOP_SEARCH_*）
  // - 窄档手机：MobileNav 顶栏右缘，保持自然宽度（<640px 会退化成 44px 方形图标按钮）
  // 宽档只给形态类，尺寸写在 .search-entry-compact 里统一管：
  // Tailwind 的尺寸类在 utilities 层，会压过 CSS 里那道压缩态（见 globals.css）。
  const mobileSearch = isSettings ? null : <SearchEntry />
  // 顶栏工具带能否同时容下「左入口 + 右更新胶囊」：按**实测可用宽度**分档，
  // 不用视口宽度 —— 带子被内容列宽度与 max-w-[1200px] 双重约束，两者不成正比。
  // 需要的内联宽度 = 左右内边距 + 入口（上限 380）+ 间距 16 + 胶囊 237（约 646；取 700 留余量）；
  // 不够时把更新提示退回内容流里的整行横幅，避免两端叠在一起（520px 窗口实测会重叠
  // 200px 以上：入口 240–276 与胶囊 133–370）。
  const { ref: topBandRef, width: topBandWidth } = useContainerWidth<HTMLDivElement>()
  const inlineUpdate = hasFloatingTopBar && topBandWidth !== null && topBandWidth >= TOP_BAND_MIN_INLINE
  // 入口宽度：`clamp(下限, 带子宽 × 比例, 上限)`。未测量时先按上限画，
  // 随后由 useContainerWidth 的 useLayoutEffect 在 paint 前修正，不会闪。
  // 可用上限：带子宽度与「窗口右端让出的空间」取小。
  // 侧栏 224px 是固定列（`w-56`），右端更新胶囊区约 300px，两者之间才是入口能伸到的范围。
  const topSearchAvailable =
    topBandWidth === null
      ? TOP_SEARCH_MAX_W
      : Math.min(topBandWidth, window.innerWidth - 224 - TOP_SEARCH_RIGHT_RESERVE)
  const topSearchWidth =
    topBandWidth === null
      ? TOP_SEARCH_MAX_W
      : Math.round(
          Math.min(
            TOP_SEARCH_MAX_W,
            Math.max(Math.min(TOP_SEARCH_MIN_W, topSearchAvailable), topSearchAvailable * TOP_SEARCH_BAND_RATIO)
          )
        )
  // 空间不足时（窄窗 + 侧栏 + 右端控件把中间挤没）收成图标钮：此时再画成长条，
  // 要么被压成畸形胶囊、要么压到更新胶囊上。判据用**量出来的可用宽度**，
  // 与宽度计算同源，避免「算出来 211px 还硬画」。
  // 阈值取 TOP_SEARCH_MIN_W：比它窄的胶囊装不下「图标 + 文案 + 键帽」，
  // 本来就是该收成图标钮的形态，不必再给一个独立的魔数。
  const topSearchCollapsed = topBandWidth !== null && topSearchAvailable < TOP_SEARCH_MIN_W
  const topSearch = isSettings ? null : (
    <SearchEntry className={cn('search-entry-compact', topSearchCollapsed && 'is-icon-only')} />
  )
  const isSettingsRef = useRef(isSettings)
  useEffect(() => { isSettingsRef.current = isSettings }, [isSettings])
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      if (isSettingsRef.current) return
      e.preventDefault()
      setSearchOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSearchOpen])

  // 沉浸背景延迟挂载开关：进入详情页时先让侧栏/瓷砖折叠动画跑完（300ms）再渲染
  // 全屏模糊背景，避免软件渲染下动画期间每帧重算全屏模糊导致掉帧
  const [backdropReady, setBackdropReady] = useState(false)
  useEffect(() => {
    if (!isSongDetail) {
      setBackdropReady(false)
      return
    }
    const t = setTimeout(() => setBackdropReady(true), 320)
    return () => clearTimeout(t)
  }, [isSongDetail])

  // 进出详情页过渡期玻璃降级：侧栏/瓷砖宽度折叠动画（300ms）期间，
  // 玻璃模糊区域尺寸每帧变化，软件渲染下每帧重算模糊导致全屏进出场卡顿。
  // 过渡开始即挂 .glass-perf-lite 临时关闭所有玻璃 backdrop-filter，
  // 动画结束后恢复，静态视觉几乎无差异（背景色仍在，仅模糊消失 300ms）
  useEffect(() => {
    document.documentElement.classList.add('glass-perf-lite')
    const t = setTimeout(() => {
      document.documentElement.classList.remove('glass-perf-lite')
    }, 400)
    return () => {
      clearTimeout(t)
      document.documentElement.classList.remove('glass-perf-lite')
    }
  }, [isSongDetail])

  // 移动端文件夹选择器：在 App 层全局注册 handler，让 LibraryPage 与 SettingsPage
  // 的"导入音乐"/"选择下载目录"共用同一个 MobileFolderPicker（替代旧版每页各自注册的方案）
  const [folderPickerOpen, setFolderPickerOpen] = useState(false)
  // 选择器文案随用途变化（扫描目录 / 下载目录），由调用方通过 pickFolder(options) 下传
  const [folderPickerText, setFolderPickerText] = useState<FolderPickerOptions | null>(null)
  const folderPickerResolve = React.useRef<((p: string | null) => void) | null>(null)

  React.useEffect(() => {
    if (!nativeMobile) return
    setFolderPickerHandler(async (options) => {
      return new Promise<string | null>((resolve) => {
        folderPickerResolve.current = resolve
        setFolderPickerText(options ?? null)
        setFolderPickerOpen(true)
      })
    })
    return () => {
      setFolderPickerHandler(null)
      folderPickerResolve.current = null
    }
  }, [nativeMobile])

  // 移动端存储权限引导：扫描本地音乐需要存储权限（运行时「音乐和音频」权限
  // 或「所有文件访问」特殊权限）。未授权时弹引导卡片，授权回 App 后自动重扫。
  const [needsStoragePermission, setNeedsStoragePermission] = useState(false)
  // ref 用于 resume 监听里拿到最新值，避免重复注册 listener
  const needsPermissionRef = useRef(false)
  useEffect(() => { needsPermissionRef.current = needsStoragePermission }, [needsStoragePermission])

  const triggerScanForConfiguredFolders = useCallback(() => {
    if (!platform.scanFolder) return
    const folders = useLibraryStore.getState().scanFolders
    for (const folder of folders) {
      platform.scanFolder(folder).catch(() => {})
    }
  }, [])

  // 移动端没有目录 watcher，目录内的新增/改动只有启动与手动重扫两条路能被看见。
  // 用户去别的 App 下载/整理完歌再切回来，看到的是旧曲库，只能自己去点重扫。
  // 回到前台补扫一次即可，但要节流：一次热扫描对几千首的库是几千次 Capacitor 桥调用
  // （walkDir + 逐文件查重），锁屏解锁都全量扫一遍是不可接受的。60 秒内只扫第一次，
  // 已经足够覆盖「切出去下首歌再回来」这个真实场景。
  const lastResumeScanAtRef = useRef(0)
  const RESUME_SCAN_THROTTLE_MS = 60_000

  useEffect(() => {
    if (!nativeMobile) return
    // 监听 app resume：用户从系统设置授权后回到 App，重新检测；
    // 已授权则关闭引导卡片并触发扫描（让用户立即看到歌曲）
    let listener: { remove: () => void } | undefined
    let cancelled = false
    CapApp.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) return
      // 回到前台时与原生播放引擎对账：锁屏/后台期间 WebView 被冻结，
      // 锁屏控件触发的切歌/暂停等变化无法通过事件送达 JS，需主动拉取快照同步 UI
      reconcileNativePlayback().catch(() => {}).finally(() => {
        // 后台期间车机 WebView 可能被系统停摆，回到前台偶发「声音恢复了、界面停在旧帧」。
        // 只更新 React 状态不足以让合成器重新出帧：切一次合成层再还原，强制出一帧
        // （单帧代价，只在回到前台时执行一次；失败不影响功能）。
        try {
          const root = document.documentElement
          const prev = root.style.transform
          root.style.transform = 'translateZ(0)'
          requestAnimationFrame(() => { root.style.transform = prev })
        } catch {
          /* 重绘兜底失败不影响播放 */
        }
      })
      checkMediaPermissions().then((granted) => {
        if (cancelled) return
        if (!granted) return
        // 授权刚到手：立刻扫，并记下时刻（这条路径不该被节流吃掉）
        if (needsPermissionRef.current) {
          setNeedsStoragePermission(false)
          lastResumeScanAtRef.current = Date.now()
          triggerScanForConfiguredFolders()
          return
        }
        // 权限一直正常：回到前台也补扫一次，让「去别的 App 下完歌再切回来」能看到
        const now = Date.now()
        if (now - lastResumeScanAtRef.current < RESUME_SCAN_THROTTLE_MS) return
        lastResumeScanAtRef.current = now
        triggerScanForConfiguredFolders()
      }).catch(() => {})
    }).then((l) => { if (!cancelled) listener = l })
    return () => {
      cancelled = true
      listener?.remove()
    }
  }, [nativeMobile, triggerScanForConfiguredFolders])

  // 系统返回键：分层消费——先关已打开的浮层（Now Playing / 文件夹选择器 /
  // 权限弹窗 / 导航抽屉 / 搜索浮层），再退回上一屏路由；已在主屏（曲库）时
  // 提示再按一次退出，不直接杀进程。各浮层/抽屉开关经 ref 读取，保证监听只
  // 注册一次、回调内永远拿到最新状态。
  const searchOpenRef = useRef(searchOpen)
  useEffect(() => { searchOpenRef.current = searchOpen }, [searchOpen])
  const nowPlayingOpenRef = useRef(nowPlayingOpen)
  useEffect(() => { nowPlayingOpenRef.current = nowPlayingOpen }, [nowPlayingOpen])
  const folderPickerOpenRef = useRef(folderPickerOpen)
  useEffect(() => { folderPickerOpenRef.current = folderPickerOpen }, [folderPickerOpen])
  const locationRef = useRef(location)
  useEffect(() => { locationRef.current = location }, [location])
  // 主屏落点：音乐库有可用音源时是它，否则回落到我的音乐（见 lib/routes.ts homeRoute）。
  // 返回键监听只注册一次（依赖不含落点），所以最新值同样经 ref 取；
  // 同时 `home` 直接用于根路由重定向，那处在渲染期求值，音源变化会立即跟上。
  const hallAvailable = useHallAvailable()
  const home = homeRoute(hallAvailable)
  const homeRef = useRef(home)
  useEffect(() => { homeRef.current = home }, [home])
  // 音乐库失去可用性时，正停在发现页/详情页的用户被送回主屏（此刻即我的音乐）。
  // 不这么做的话有三种入口会把人留在死页上：在设置里停用了最后一个可用音源、
  // 删掉了唯一的音源配置、或从外部深链直达 /hall——入口已经藏了，页面还留着
  // 只会显示「暂不可用」的空态，与「藏掉入口」这件事自相矛盾。
  // 用 replace 而不是 push：被隐藏的入口不该留在历史里，否则返回键能把它再翻出来。
  useEffect(() => {
    if (hallAvailable) return
    if (!isHallRoute(location.pathname)) return
    navigate(home, { replace: true })
  }, [hallAvailable, location.pathname, home, navigate])
  const exitConfirmToastRef = useRef<number | null>(null)
  // 「再按一次退出」确认窗口计时器；提为 ref 以便路由切换时从外部撤销待确认状态
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!nativeMobile) return
    let listener: { remove: () => void } | undefined
    let cancelled = false
    CapApp.addListener('backButton', () => {
      const setSearchOpen = useUIStore.getState().setSearchOpen
      const { mobileDrawerOpen, setMobileDrawerOpen } = useUIStore.getState()
      const playlistState = usePlaylistStore.getState()

      // ① 全屏 Now Playing 浮层：关闭即返回
      if (nowPlayingOpenRef.current) {
        playlistState.setMobileNowPlaying(false)
        return
      }
      // ①.5 播放队列浮层：收起浮层
      if (playlistState.showQueuePanel) {
        playlistState.setQueuePanel(false)
        return
      }
      // ② 文件夹选择器：视为取消选择（resolve(null)），调用方按取消处理
      if (folderPickerOpenRef.current) {
        setFolderPickerOpen(false)
        if (folderPickerResolve.current) {
          folderPickerResolve.current(null)
          folderPickerResolve.current = null
        }
        return
      }
      // ③ 存储权限引导弹窗：点返回等同「稍后再说」，不退出
      if (needsPermissionRef.current) {
        setNeedsStoragePermission(false)
        return
      }
      // ④ 导航抽屉：收起抽屉
      if (mobileDrawerOpen) {
        setMobileDrawerOpen(false)
        return
      }
      // ⑤ 全局搜索浮层
      if (searchOpenRef.current) {
        setSearchOpen(false)
        return
      }

      // ⑥ 路由返回：详情页/歌单页与屏内返回按钮行为一致（回上一页）；
      //    其他非主屏页回主屏；已在主屏（音乐库，或回落后是我的音乐）则进入
      //    「再按一次退出」确认流程
      const path = locationRef.current.pathname
      if (isRoute(ROUTE_PATHS.songDetail, path) || isRoute(ROUTE_PATHS.playlist, path)) {
        // 应用内无历史可退（如冷启动直达详情页）时兜底回主屏
        if (window.history.length > 1) navigate(-1)
        else navigate(homeRef.current)
        return
      }
      if (path !== homeRef.current) {
        navigate(homeRef.current)
        return
      }
      // 主屏：二次确认退出，避免误触直接杀进程
      if (exitTimerRef.current) {
        // 待确认窗口内第二次按下：真正退出
        clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
        if (exitConfirmToastRef.current !== null) {
          dismissToast(exitConfirmToastRef.current)
          exitConfirmToastRef.current = null
        }
        CapApp.exitApp()
        return
      }
      // 取译文走 appTranslate() 而非闭包里的 t：本监听只注册一次（依赖不含语言），
      // 闭包捕获的 t 会在切语言后停留在旧语言上
      exitConfirmToastRef.current = toast(appTranslate()('shell.back.pressAgainToExit'), { duration: 2000 })
      exitTimerRef.current = setTimeout(() => {
        exitTimerRef.current = null
        if (exitConfirmToastRef.current !== null) {
          dismissToast(exitConfirmToastRef.current)
          exitConfirmToastRef.current = null
        }
      }, 2000)
    }).then((l) => {
      if (cancelled) l.remove()
      else listener = l
    })
    return () => {
      cancelled = true
      listener?.remove()
      if (exitTimerRef.current) {
        clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
      }
      if (exitConfirmToastRef.current !== null) {
        dismissToast(exitConfirmToastRef.current)
        exitConfirmToastRef.current = null
      }
    }
  }, [nativeMobile, navigate, setSearchOpen])

  // 授予权限：先尝试系统弹窗申请「音乐和音频」权限（一键）；
  // 若系统不再弹窗（永久拒绝）则跳转应用设置页，由用户手动开启
  const handleGrantStoragePermission = useCallback(() => {
    requestMediaPermissions().then((granted) => {
      if (granted) {
        setNeedsStoragePermission(false)
        triggerScanForConfiguredFolders()
      } else {
        openAllFilesAccessSettings().catch(() => {})
      }
    }).catch(() => {
      openAllFilesAccessSettings().catch(() => {})
    })
  }, [triggerScanForConfiguredFolders])

  const handleFolderPickerClose = useCallback(() => {
    setFolderPickerOpen(false)
    if (folderPickerResolve.current) {
      folderPickerResolve.current(null)
      folderPickerResolve.current = null
    }
  }, [])

  const handleFolderSelected = useCallback((path: string) => {
    setFolderPickerOpen(false)
    if (folderPickerResolve.current) {
      folderPickerResolve.current(path)
      folderPickerResolve.current = null
    }
  }, [])

  // 路由切换时关闭移动端全屏 Now Playing（避免切到其他页时残留遮罩）；
  // 同时撤销「再按一次返回退出」的待确认状态，避免提示残留期间再次按返回时误退出
  useEffect(() => {
    usePlaylistStore.getState().setMobileNowPlaying(false)
    if (exitConfirmToastRef.current !== null) {
      dismissToast(exitConfirmToastRef.current)
      exitConfirmToastRef.current = null
    }
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
  }, [location.pathname])
  // ⚠️ 性能关键：只订阅低频变化字段，避免 progress 每 250ms 触发整树重渲染
  // progress / duration / isPlaying 等高频字段由 PlayerBar / LyricsView 自行订阅
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const volume = usePlayerStore((s) => s.volume)
  const muted = usePlayerStore((s) => s.muted)
  const repeatMode = usePlayerStore((s) => s.repeatMode)
  const shuffleMode = usePlayerStore((s) => s.shuffleMode)
  const theme = useLibraryStore((s) => s.theme)
  // 加密音频弹窗（扫描完成时自动打开、曲库页横幅也能打开）：全局唯一一份，
  // 因此挂在 App 层而不是曲库页——用户可能正在别的页面时扫描完成
  const encryptedDialogOpen = useLibraryStore((s) => s.encryptedDialogOpen)
  const openEncryptedDialog = useLibraryStore((s) => s.openEncryptedDialog)
  const closeEncryptedDialog = useLibraryStore((s) => s.closeEncryptedDialog)
  // 当前曲目的最新封面路径：playerStore.currentTrack 只是播放时的快照，
  // 封面可能在 UI 渲染时才异步提取/升级（CoverImage → libraryStore.updateTrack），
  // 取库中最新值才能把锁屏 artwork 补写给原生（见下方 mediaSession effect）
  const currentCoverPath = useLibraryStore((s) => {
    if (!currentTrack) return undefined
    const record = s.tracks.find((t) => t.id === currentTrack.id)
    return record?.coverPath || currentTrack.coverPath || currentTrack.coverUrl
  })

  // 保留 themeColor hook 以维持封面色提取功能（用于 lyrics 渐变等非装饰场景）
  // 在线曲目无本地 coverPath 时回退到远端 coverUrl
  useThemeColor(currentTrack?.coverPath || currentTrack?.coverUrl)

  /**
   * 「其他应用播放声音时」的设置 → 会执行它的那一端。
   *
   * 两端执行方式不同，但用户只看到**一个**设置项（'pause' | 'continue'）：
   *   · 桌面：'pause' = 打开互斥（轮询 + 抢占 + 让位），'continue' = 关掉服务（不干预）；
   *     所以这里喂给主进程的是 enable 布尔值（'continue' 即不启用）。
   *   · Android：原生引擎始终持有音频焦点，只由这一档决定「焦点丢失时要不要暂停」，
   *     所以直接下发取值。
   *
   * 三个刻意的选择：
   * 1. **启动也推一次**（不是只在变化时推）：持久化的设置与主进程/原生状态必须一致。
   *    少这一次，上次选了继续播放的用户重启后仍会被让位/接通。
   * 2. 用 `store.subscribe` 而不是 React 选择器订阅：AppLayout 刻意只订阅低频字段
   *    （见上方性能注释），把设置引成渲染依赖会让每次切换都重渲染整个外壳。
   * 3. 失败静默：平台不支持时设置页已经提示过一次，这里再弹一次只是噪音；
   *    而 IPC 异常不该影响启动流程。
   */
  useEffect(() => {
    const push = (behavior: 'pause' | 'continue') => {
      // 桌面端暴露的是 setAudioFocusEnabled（移动端没有这个方法，能力缺失走另一条链）
      if (platform.setAudioFocusEnabled) {
        void platform.setAudioFocusEnabled(behavior === 'pause')?.catch(() => {})
        return
      }
      void platform.setAudioFocusYieldBehavior?.(behavior)?.catch(() => {})
    }
    push(useLibraryStore.getState().audioFocusYieldBehavior)
    return useLibraryStore.subscribe((state, prev) => {
      if (state.audioFocusYieldBehavior === prev.audioFocusYieldBehavior) return
      push(state.audioFocusYieldBehavior)
    })
  }, [])

  /**
   * 播放态 → 主进程（音频焦点的「本应用是否真的在出声」这一事实）。
   *
   * 主进程据此决定「我该不该占着焦点／该不该让位」，所以它必须是**实时**的：
   * 少了上报，主进程只能拿 UI 意图猜，用户暂停后仍会被当成在播放，
   * 别的应用一出声就出现双方反复互相压制的拉锯。
   *
   * 同样用 `store.subscribe` 而不是选择器：isPlaying 随每次播放/暂停变化，
   * AppLayout 订阅它会把整个外壳拖进重渲染（PlayerBar 已自行订阅）。
   */
  useEffect(() => {
    if (!platform.reportPlaybackState) return
    // 启动先对齐一次：主进程的认知可能还停在上一进程退出时的状态
    platform.reportPlaybackState(usePlayerStore.getState().isPlaying)
    return usePlayerStore.subscribe((state, prev) => {
      if (state.isPlaying === prev.isPlaying) return
      platform.reportPlaybackState?.(state.isPlaying)
    })
  }, [])

  // 启动时检查软件更新：有新版本且本次会话未提示过时展示横幅
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  useEffect(() => {
    if (!shouldShowStartupBanner()) return
    let cancelled = false
    checkForUpdate()
      .then((info) => {
        if (info && !cancelled) {
          setUpdateInfo(info)
          markStartupBannerShown()
        }
      })
      .catch(() => {
        // 网络不可用 / API 限流时静默跳过，不打扰用户
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * 启动时插件加载异常的一次性提示。
   *
   * 这条提示的存在理由是产品决定，不是实现细节：**插件坏了不能影响启动**，
   * 但用户有权知道"为什么我的音源少了几个"。所以启动流程全程不抛错（见
   * shared 的 `plugin/health.ts`），失败只汇总成一条 toast —— 一行字 + 一个
   * 「查看」跳到设置页，那里逐条列出插件 id 与原因。
   *
   * 三个刻意的选择：
   * 1. **只提示一次**（模块级 `pluginStartupWarned`）：StrictMode 开发模式会双挂载
   *    effect，不挡住就会出现两条一模一样的提示。
   * 2. **不阻塞首屏**：报告读取是异步的，且失败时静默（`loadPluginStartupReport`
   *    返回 null）；插件是背景功能，为它延后渲染不值得。
   * 3. **不弹对话框**：模态框会打断"打开软件就想放歌"这条主路径。
   */
  useEffect(() => {
    if (pluginStartupWarned) return
    pluginStartupWarned = true
    let cancelled = false
    loadPluginStartupReport()
      .then((report) => {
        if (cancelled) return
        const notice = describeStartupFailures(report, appTranslate())
        if (!notice) return
        toast(notice.message, {
          type: 'error',
          action: {
            label: notice.actionLabel,
            onClick: () => navigate(ROUTES.settings),
          },
        })
      })
      .catch(() => {
        // 读报告本身失败：不提示。插件页里仍会如实列出目录与坏文件。
      })
    return () => {
      cancelled = true
    }
  }, [navigate])

  useEffect(() => {
    initAudioAnalyser()
    // 歌单同步：注册局域网桥 + 启调度 + 订阅歌单变更（幂等，重复调用无副作用）。
    // 与 audio analyser 一样挂在这里而不是各页面里：同步是进程级行为，
    // 用户没打开设置页时也必须照常跑启动同步与定时同步
    initPlaylistSync()

    // 恢复上次播放状态（不自动播放，仅恢复曲目和进度）
    // 延迟 500ms 等待 audioContext 初始化和 tracks 加载
    let restoreTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      usePlayerStore.getState().restorePlayback()
    }, 500)

    // 订阅平台事件，收集取消函数以便 effect 清理时移除，避免监听器泄漏/重复注册
    const unsubscribers: Array<() => void> = []
    // 初始加载的版本号为 0：scan:complete 事件将递增版本号，
    // 如果 getAllTracks 延迟响应在 scan:complete 之后到达，版本号更小，会被跳过
    if (platform.getAllTracks) {
      platform.getAllTracks().then((tracks: Track[]) => {
        useLibraryStore.getState().setTracks(tracks, 0)
      })
    }
    // scan:complete 递增版本号，确保其数据优先级高于 getAllTracks
    let scanCompleteVersion = 1
    if (platform.onTracksScanned) {
      unsubscribers.push(
        platform.onTracksScanned((scannedTracks: Track[]) => {
          flushScannedTracks()
          useLibraryStore.getState().setTracks(scannedTracks, scanCompleteVersion++)
          // 扫描结束（本轮的 scan:encrypted 已全部到达）：若扫到了尚未提示过的加密音频，
          // 直接弹窗提示「扫描到加密歌曲，需要重新下载可播放的版本」。
          // 每条只提示一次（store 里按 path 记账），避免每次重扫都弹
          useLibraryStore.getState().promptEncryptedIfNew()
        })
      )
    }
    // 渐进式刷新：扫描期间每解析完一首平台都会推送一次。逐首写 store 会让每次
    // 都触发一次整表重渲染（上千首时直接卡死），因此在这里合并成批：
    // 攒满 SCAN_BATCH_SIZE 首或距首次入队超过 SCAN_FLUSH_MS 才写一次。
    if (platform.onTrackScanned) {
      unsubscribers.push(
        platform.onTrackScanned((track: Track) => {
          pendingScanned.push(track)
          if (pendingScanned.length >= SCAN_BATCH_SIZE) {
            flushScannedTracks()
          } else if (!scanFlushTimer) {
            scanFlushTimer = setTimeout(flushScannedTracks, SCAN_FLUSH_MS)
          }
        })
      )
      unsubscribers.push(() => {
        if (scanFlushTimer) clearTimeout(scanFlushTimer)
        scanFlushTimer = null
        pendingScanned = []
      })
    }
    // 扫描时发现目录已从磁盘删除：主进程已清理该目录的曲目并推送最新列表，
    // 这里同步移除目录配置，避免每次启动都重复扫描一个不存在的目录
    if (platform.onFolderMissing) {
      unsubscribers.push(
        platform.onFolderMissing(({ folder, removed }) => {
          console.warn(`[Scan] 目录已不存在，已从曲库清理 ${removed} 首曲目并移除该扫描目录:`, folder)
          useLibraryStore.getState().removeScanFolder(folder)
        })
      )
    }
    // 加密音频（QQ 音乐等平台下载的密文）解析必失败、永远进不了曲库。
    // 收进 store 供曲库页展示「发现 N 个加密文件 → 用音源重下一份」的入口；
    // 按 path 去重，每次启动/重扫重复上报同一批文件不会堆积
    if (platform.onEncryptedAudioFound) {
      unsubscribers.push(
        platform.onEncryptedAudioFound((file: EncryptedAudioFile) => {
          useLibraryStore.getState().addEncryptedFile(file)
        })
      )
    }
    // 本轮扫描的加密文件全集：用来**对账**掉已不存在的待处理项。
    // 没有这条，列表只增不减 —— 用户在文件管理器里删掉密文、或用别的工具转成明文后，
    // 那条记录会永远挂着，点「替换」时服务层拿着已消失的路径去下载并清理，
    // 表现是「替换成功、原件还在」或「白下了一遍本来就在库里的歌」。
    if (platform.onEncryptedScanDone) {
      unsubscribers.push(
        platform.onEncryptedScanDone(({ folder, paths }) => {
          useLibraryStore.getState().reconcileEncryptedFiles(folder, paths)
        })
      )
    }
    // 扫描失败必须给用户明确提示：未授权时用户只会看到 0 首歌且无任何报错，
    // 极易误以为是软件本身的缺陷（而非缺少存储权限）
    if (platform.onScanError) {
      let lastErrorAt = 0
      unsubscribers.push(
        platform.onScanError((error: { folder: string; message: string }) => {
          console.warn('[Scan] 后台扫描失败:', error.message)
          if (isMobile()) {
            checkMediaPermissions().then((granted) => {
              if (!granted) {
                // 权限缺失：弹引导卡片（幂等，多个目录连续失败不会重复弹多个）
                setNeedsStoragePermission(true)
              } else {
                // 权限正常却仍失败（目录被删/损坏等）：5 秒去重，避免多目录连续弹窗
                const now = Date.now()
                if (now - lastErrorAt > 5000) {
                  lastErrorAt = now
                  alert(error.message)
                }
              }
            }).catch(() => {})
          } else {
            // 桌面端同样提示扫描失败（5 秒去重），否则用户只看到歌曲数目不变
            // 却完全不知道扫描失败了，极易误认为是软件本身的缺陷
            const now = Date.now()
            if (now - lastErrorAt > 5000) {
              lastErrorAt = now
              toast(error.message, { type: 'error', duration: 5000 })
            }
          }
        })
      )
    }

    // 监听系统媒体键（桌面端 globalShortcut/MPRIS，移动端 mediaSession）
    if (platform.onMediaControl) {
      unsubscribers.push(
        platform.onMediaControl((action: string) => {
          const playerState = usePlayerStore.getState()
          switch (action) {
            case 'toggle-play':
              playerState.togglePlay()
              break
            // 'pause' / 'resume' 是**主进程音频焦点**下发的确定性动作（让位 / 续播），
            // 刻意不复用 toggle-play：判定与下发之间隔着 IPC 往返，期间用户可能已经
            // 自己点了播放/暂停，toggle 会把刚做的操作抵消回去（明明该续播却又暂停）。
            case 'pause':
              playerState.pause()
              break
            case 'resume':
              playerState.play()
              break
            case 'next':
              playerState.next()
              break
            case 'previous':
              playerState.previous()
              break
            case 'stop':
              playerState.reset()
              break
          }
        })
      )
    }

    // 每次启动在后台静默重新扫描所有已配置的音乐目录
    // 用于同步移除已被删除的歌曲记录并纳入新增文件；扫描在后台执行不阻塞 UI、无任何提示，
    // 列表通过 onTracksScanned 事件自动刷新；平台已串行化扫描队列，失败仅记录日志
    if (platform.scanFolder && !initialScanTriggered) {
      const folders = useLibraryStore.getState().scanFolders
      // 守卫只在**确实要扫**时才消耗：没有配置目录时先占掉它，等于让「之后再加目录」
      // 这条路径也失去启动扫描的兜底（现在靠 addScanFolder 后显式扫描，但那个约定
      // 在任何一个新入口忘了调时就静默失效）。长度判断放在守卫之内、赋值之前，
      // StrictMode 双挂载仍然只会扫一次。
      if (folders.length > 0) {
        initialScanTriggered = true
        const doScan = () => {
          for (const folder of folders) {
            platform.scanFolder!(folder).catch(() => {})
          }
        }
        if (isMobile()) {
          // 移动端：先申请存储权限再扫描。未授权时 readdir 会静默失败，
          // 用户只会看到 0 首歌且无任何提示，会误以为是软件本身的缺陷
          requestMediaPermissions().then((granted) => {
            if (granted) {
              doScan()
            } else {
              setNeedsStoragePermission(true)
            }
          }).catch(doScan)
        } else {
          doScan()
        }
      }
    }

    // 网络存储（WebDAV）来源同样在启动时后台静默重扫：远端可能新增/删除文件，
    // 用户改过来源配置（地址、根目录）后也需要重新对齐。仅扫描 enabled 的来源
    // （设置页的启用开关就是控制它）；主进程侧同样串行化，失败只记日志。
    // WebDAV 无法像本地目录那样挂 fs.watch，所以启动重扫是远端变更的主要同步入口。
    if (platform.scanLibrarySource) {
      const sources = useLibraryStore.getState().librarySources.filter((s) => s.enabled)
      for (const source of sources) {
        platform.scanLibrarySource(source.id).catch(() => {})
      }
    }

    return () => {
      if (restoreTimer) {
        clearTimeout(restoreTimer)
        restoreTimer = null
      }
      for (const unsub of unsubscribers) unsub()
      stopPlayback()
    }
  }, [])

  useEffect(() => {
    // 同步 <html> 的 dark 类与 meta theme-color（移动端状态栏颜色随主题翻转）
    const apply = (isDark: boolean) => {
      document.documentElement.classList.toggle('dark', isDark)
      // 挂载 DS 风格层的作用域属性：`--ds-*` 系列 token 全部定义在
      // `[data-ds-theme]` / `.ds-scope` 之下（ds-tokens.css 刻意不使用 :root，
      // 以隔离命名空间、绝不覆盖 --fc-* 与 shadcn 变量）。
      // 若不挂这个属性，任何取值写成 var(--ds-*) 的 Tailwind class 都会解析为
      // 空值而**静默失效**（构建无报错、class 也在产物里，但计算值为 none/
      // 0px）——例如 shadow-ds-card、backdrop-blur-ds。因此这里必须与 dark 类
      // 同步挂载，且取值只能是 light/dark（ds-tokens.css 只认这两个值）。
      document.documentElement.setAttribute('data-ds-theme', isDark ? 'dark' : 'light')
      // Android 系统栏（状态栏）跟随主题：Capacitor 的 StatusBar 配置只应用一次，
      // 主题切换后不会自愈，必须在每次主题变更时同步。插件不存在时静默跳过
      syncSystemBars(isDark)
      const meta = document.querySelector('meta[name="theme-color"]')
      // 与 index.html 首帧脚本、globals.css 的 --fc-bg 同值。这里每次主题变更都会
      // 重写 meta，写旧值等于把首帧脚本刚校正过的颜色又改回去（状态栏与画布割裂）。
      if (meta) meta.setAttribute('content', isDark ? '#08090C' : '#EBEEF2')
    }
    if (theme === 'dark') {
      apply(true)
    } else if (theme === 'light') {
      apply(false)
    } else {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      apply(prefersDark)
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      const handler = (e: MediaQueryListEvent) => apply(e.matches)
      mq.addEventListener('change', handler)
      return () => mq.removeEventListener('change', handler)
    }
  }, [theme])

  const handleTogglePlay = useCallback(() => {
    usePlayerStore.getState().togglePlay()
  }, [])

  const handleNext = useCallback(() => {
    usePlayerStore.getState().next()
  }, [])

  const handlePrevious = useCallback(() => {
    usePlayerStore.getState().previous()
  }, [])

  const handleSeek = useCallback((seconds: number) => {
    usePlayerStore.getState().seekTo(seconds)
  }, [])

  const handleVolumeChange = useCallback((v: number) => {
    usePlayerStore.getState().setVolume(v)
  }, [])

  const handleToggleMute = useCallback(() => {
    usePlayerStore.getState().toggleMute()
  }, [])

  const handleCyclePlayMode = useCallback(() => {
    usePlayerStore.getState().cyclePlayMode()
  }, [])

  // 键盘快捷键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 忽略输入框中的按键
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return

      const playerState = usePlayerStore.getState()

      switch (e.code) {
        case 'Space':
          e.preventDefault()
          playerState.togglePlay()
          break
        case 'ArrowRight':
          if (e.shiftKey) {
            // Shift+→ 快进 10 秒
            e.preventDefault()
            playerState.seekTo(playerState.progress + 10)
          }
          break
        case 'ArrowLeft':
          if (e.shiftKey) {
            // Shift+← 快退 10 秒
            e.preventDefault()
            playerState.seekTo(Math.max(0, playerState.progress - 10))
          }
          break
        case 'ArrowUp':
          if (e.ctrlKey || e.metaKey) {
            // Ctrl/Cmd+↑ 音量 +
            e.preventDefault()
            playerState.setVolume(Math.min(1, playerState.volume + 0.1))
          }
          break
        case 'ArrowDown':
          if (e.ctrlKey || e.metaKey) {
            // Ctrl/Cmd+↓ 音量 -
            e.preventDefault()
            playerState.setVolume(Math.max(0, playerState.volume - 0.1))
          }
          break
        case 'KeyN':
          if (e.ctrlKey || e.metaKey) {
            // Ctrl/Cmd+N 下一首
            e.preventDefault()
            playerState.next()
          }
          break
        case 'KeyP':
          if (e.ctrlKey || e.metaKey) {
            // Ctrl/Cmd+P 上一首
            e.preventDefault()
            playerState.previous()
          }
          break
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Media Session API - 让 OS 识别媒体键并显示播放信息
  // 移动端原生播放引擎自带系统级 MediaSession（锁屏/通知栏控件直接操作原生引擎），
  // WebView 的 navigator.mediaSession 仅在桌面端/纯 Web 环境生效，避免两套控件冲突
  useEffect(() => {
    if (isNativePlayerAvailable()) return
    if ('mediaSession' in navigator) {
      // 设置媒体操作处理器
      navigator.mediaSession.setActionHandler('play', () => {
        usePlayerStore.getState().play()
      })
      navigator.mediaSession.setActionHandler('pause', () => {
        usePlayerStore.getState().pause()
      })
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        usePlayerStore.getState().previous()
      })
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        usePlayerStore.getState().next()
      })
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const skipTime = details.seekOffset || 10
        const playerState = usePlayerStore.getState()
        playerState.seekTo(Math.max(0, playerState.progress - skipTime))
      })
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const skipTime = details.seekOffset || 10
        const playerState = usePlayerStore.getState()
        playerState.seekTo(playerState.progress + skipTime)
      })
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined) {
          usePlayerStore.getState().seekTo(details.seekTime)
        }
      })
    }
  }, [])

  // 更新 Media Session 元数据（曲目信息）
  // 移动端：原生引擎自行维护 metadata/PlaybackState，但队列下发时封面可能尚未提取，
  // 这里在封面就绪/变化时补写一次，否则锁屏长期停在默认音符占位图
  useEffect(() => {
    if (isNativePlayerAvailable()) {
      nativeUpdateArtwork(currentCoverPath)
      return
    }
    if ('mediaSession' in navigator && currentTrack) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album || 'Aurora Music',
        // MediaImage 只接受 http/https/data/blob，本地文件协议不被支持，故不设 artwork
      })
    }
  }, [currentCoverPath, currentTrack])

  // 更新 MPRIS 元数据（Linux 媒体键支持，桌面端专用）
  useEffect(() => {
    const api = (window as any).electronAPI
    if (api?.updateMprisMetadata) {
      const playerState = usePlayerStore.getState()
      api.updateMprisMetadata(currentTrack, playerState.isPlaying)
    }
  }, [currentTrack])

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden relative bg-background text-foreground ambient-backdrop">
      {/* 色场色斑层：四个独立元素，各自一段 radial-gradient。
          必须分开成独立元素——若把多段 radial-gradient 塞进同一个元素的 background，
          它们会先叠加成一张图，各色相互相中和成一片灰雾；
          独立分层后每层各自保持色相与边缘，玻璃才折射得出「一条条光带」。
          z-index:-1 + 根容器 isolation:isolate，保证始终沉在所有内容之下。

          ⚠️ 性能：色斑一律用 radial-gradient 做柔边，**不要加 filter: blur()**。
          模糊 + 无限漂移动画共存时，滤镜每帧失效重算，会让整个界面掉到个位数帧率；
          而 radial-gradient 是静态背景图，位移只走合成层，实测满帧。
          三层各自套 .ambient-blob__drift 承载漂移动画（详见 globals.css 对应注释）。 */}
      <div aria-hidden className="ambient-blob ambient-blob--depth" />
      <div aria-hidden className="ambient-blob ambient-blob--primary">
        <div className="ambient-blob__drift" />
      </div>
      <div aria-hidden className="ambient-blob ambient-blob--secondary">
        <div className="ambient-blob__drift" />
      </div>
      <div aria-hidden className="ambient-blob ambient-blob--glow">
        <div className="ambient-blob__drift" />
      </div>
      {/* 歌曲详情页沉浸背景：封面模糊背景提升到窗口级，覆盖顶部标题栏区域，消除顶部黑边 */}
      {/* 延迟 320ms 挂载：等侧栏/瓷砖折叠动画结束再渲染背景，
          否则动画期间每帧重算模糊，展开过程严重掉帧；
          详情页内切歌时 backdropReady 已为 true，背景立即随新封面更新 */}
      {isSongDetail && currentTrack && backdropReady && (
        <div
          aria-hidden
          className="absolute inset-0 overflow-hidden pointer-events-none animate-[backdrop-fade-in_.45s_ease]"
        >
          {/* 沉浸背景：封面全尺寸铺满（object-cover），不加 CSS blur、不做 scale 放大——
              旧方案的全屏 blur-[64px] 卡顿源于滤镜每帧全屏重算；无滤镜的静态图层
              只一次性光栅化缓存，逐帧仅合成，成本低于玻璃 backdrop-filter（实测不影响滚动）。
              封面原图约 600px，放大到窗口尺寸仅有轻微双线性柔化，轮廓清晰 */}
          <div className="absolute inset-0 opacity-55">
            {/* 无封面时不画「首字占位」：窗口尺寸的巨字会变成一坨色块，这里保持透明让氛围光兜底 */}
            <CoverImage track={currentTrack} alt="" className="w-full h-full object-cover" fallback={null} />
          </div>
          <div className="absolute inset-0 bg-gradient-to-b from-background/75 via-background/50 to-background/95" />
          <div
            className="absolute inset-0"
            style={{ background: 'radial-gradient(ellipse 60% 45% at 28% 18%, rgba(var(--fc-accent-rgb),.10), transparent 65%)' }}
          />
        </div>
      )}

      {/* Mineradio SVG 色差玻璃滤镜定义（隐藏，仅注入 DOM 让 url(#...) 引用生效） */}
      <GlassSvgFilter />

      {/* 软件内轻量提示挂载点：替代系统 alert/confirm 弹窗 */}
      <ToastHost />

      {/* 「从曲库移除」二次确认：全局挂一次（曲目菜单遍布曲库/收藏/最近/详情四页，
          逐页各持一份会让 memo 的虚拟行在滚出视口时丢掉弹层状态） */}
      <RemoveTrackConfirmHost />

      {/* 搜索浮层：portal 到 body 全屏覆盖，任意页面唤起均可见 */}
      {searchOpen && <SearchOverlay onClose={() => setSearchOpen(false)} />}

      {/* 内置软件更新：下载进度/安装对话框（全局唯一实例，横幅与设置页共用） */}
      <UpdateDownloadDialog />

      {/* 桌面外壳标题栏：浮层（不占文档流），只承载右侧窗口控制按钮
          + 应用级更新提示（更新属应用内容，不塞进窗口控制区，见 TitleBar 的 trailing） */}
      <TitleBar
        trailing={updateInfo ? <UpdateBanner info={updateInfo} onClose={() => setUpdateInfo(null)} variant="compact" /> : null}
      />

      {/* 桌面端窗口缩放手柄；移动端不需要（组件内部 isDesktop 判断返回 null） */}
      <ResizeHandles />

      {/* 移动端顶部导航：左上角汉堡菜单 + 左侧抽屉（替代底部 BottomTabBar） */}
      {/* 移动端窄档顶部导航：左上角汉堡菜单 + 左侧抽屉
          （宽档移动端不渲染：那时走固定侧栏，与桌面同构） */}
      {/* 右侧插槽注入全局搜索入口：窄档手机上是 36px 图标按钮，与汉堡同一行 */}
      {showMobileNav && <MobileNav>{mobileSearch}</MobileNav>}

      {/* 主区域：侧栏 + 内容 + 右侧封面瓷砖 */}
      <div className="flex-1 flex overflow-hidden relative">
        {/* 桌面端侧栏 — Liquid Glass 材质，悬浮于 ambient-backdrop 之上 */}
        {/* 导航形态按**可用宽度**分档（不是平台名，理由见上方 showMobileNav 注释）：
            宽档 → 固定侧栏；窄档移动端 → 顶部汉堡 + 抽屉（MobileNav） */}
        {/* 详情页不卸载而是宽度折叠动画：直接卸载会让内容列宽度突变，
            居中的悬浮播放条瞬间横移（跳动）；折叠动画让播放条平滑过渡 */}
        {!showMobileNav && (
          <aside
            className={cn(
              'flex-shrink-0 overflow-hidden transition-[width] duration-300 ease-apple',
              // 侧栏与内容区之间保留一条发丝边：玻璃底改为实色后两区明度差已经稳定，
              // 但「差一档灰」在浅色主题与暖色封面下仍可能读不出边界，1px 描边把它钉死。
              // （顶边高亮仍由 glass-flush-top 移除，否则裸露成窗口上沿白线）
              'glass-regular glass-flush-top shadow-none border-r border-white/[0.07]',
              isSongDetail ? 'w-0' : 'w-56',
            )}
          >
            {/* pt 补回浮层带高度（--titleband-h）：玻璃面板自身从窗口顶 y=0 起铺，其顶边高光因此
                贴着窗口上沿；内容仍从带子下方开始，位置与占位时逐像素一致 */}
            <div className={cn('w-56 h-full flex flex-col', hasFloatingTopBar && 'pt-[var(--titleband-h)]')}>
              <Sidebar />
            </div>
          </aside>
        )}

        {/* 主内容区 */}
        {/* 歌曲详情页（桌面端）放开 overflow 裁切：详情滚动容器需上延到窗口顶，
            把裁切边移到窗口边界，否则内容阴影/光晕滚过标题栏底边时会形成横向断层线 */}
        {/* 详情页放开 overflow 时需用 min-h-0 抵消 flex 子项 min-height:auto，
            否则 main 会被内容撑到全文高度、滚动容器失去滚动能力 */}
        <main
          className={cn(
            'relative flex-1 flex flex-col min-w-0 bg-transparent',
            isSongDetail && !mobile ? 'overflow-visible min-h-0' : 'overflow-hidden',
          )}
        >
          <div className={cn('flex-1 flex min-h-0', isSongDetail && !mobile ? 'overflow-visible' : 'overflow-hidden')}>
            {/* 内容列：页面路由 + 悬浮播放条（播放条相对内容列居中，避免压到右侧歌词瓷砖） */}
            {/* pt 补回浮层带高度（--titleband-h）：标题栏与顶栏工具带都已改为绝对定位浮层
                （不占文档流），主区域从窗口顶 y=0 起算。padding 加在本列而非 main 上，
                才能让同处 main 内的右侧封面瓷砖也跟着铺到窗口顶（玻璃顶边高光因此落在
                窗口上沿，不再裸露在标题栏下方）；内容仍从带子下方开始，与占位时逐像素一致，
                详情页滚动容器的负向上延也仍相对本 padding 盒定位、上延到窗口顶的行为不变 */}
            <div className={cn('relative flex-1 flex flex-col min-w-0', hasFloatingTopBar && 'pt-[var(--titleband-h)]', isSongDetail && !mobile && 'min-h-0')}>
              {/* 顶栏工具带：落在窗口顶部那条浮层带里（高度 --titleband-h，内容列以等量 pt 让位）。
                  带子两端对齐 —— 左端搜索入口，右端照样是「真正属于应用」的控件
                  （桌面端更新提示挂在 TitleBar 尾部插槽，与这条带同高同行；无外壳
                  标题栏的宽档则由本带右端承接同一枚胶囊）。
                  旧版只在左端放一个入口、右侧 800+px 全空，同时下面另占一整行放更新
                  横幅：结果是顶部那个框看着像孤零零飘在窗口上，还要再吃一行高度。
                  对齐不靠手算像素 —— 内层复刻 PageLayout 的横向约束
                  （mx-auto w-full max-w-[1200px] px-4 md:px-8），所以窗口再宽
                  （内容列限宽居中）、右侧封面瓷砖展开、详情页侧栏折叠成 0 宽，
                  入口都始终与页面大标题左缘同轴，不必按外壳逐档维护偏移值。
                  **居中（items-center + 带高 68px）**：44px 入口上下各留 12px，
                  重心落在带子中线上；若改成底对齐，入口会随着带高增加再次贴回窗口顶，等于没下移。
                  条本身不拦截点击（pointer-events-none），只有两端实体可交互。
                  ⚠️ z 必须高于 TitleBar（z-50）：外壳标题栏是**全宽 z-50 的拖拽层**，
                  压在下面的话命中测试会落在 .titlebar-drag 上，入口永远收不到点击
                  （DOM 里看得见、点不动），而这在 CDP 里不报任何错。实体另外显式标
                  no-drag，避免 Electron 把这块也当成窗口拖拽区。
                  ⚠️ 移动端全屏 Now Playing 是 z-50 的 fixed 全覆盖层（自带顶部关闭
                  按钮），宽档移动端（车机 / 平板）同样有这条带 —— 不主动让位就会
                  盖住播放页自己的顶栏，故该浮层打开期间整条带子不渲染。 */}
              {hasFloatingTopBar && !nowPlayingOpen && (
                <div
                  className="absolute top-0 left-0 right-0 z-[60] flex items-center pointer-events-none"
                  style={{ height: 'var(--titleband-h)' }}
                >
                  <div
                    ref={topBandRef}
                    className="mx-auto w-full max-w-[1200px] px-4 md:px-8 flex items-center justify-between"
                  >
                    {topSearch && (
                      <div
                        className="titlebar-no-drag pointer-events-auto"
                        /* 入口宽度由带子实测宽度算好后经 CSS 变量下传：
                           尺寸只写在 .search-entry-compact 一处（utilities 层会压过它，
                           见 globals.css），这里不下发任何尺寸类 */
                        style={{ '--top-search-w': `${topSearchWidth}px` } as React.CSSProperties}
                      >
                        {topSearch}
                      </div>
                    )}
                    {/* 更新胶囊：外壳标题栏已代为承载时不重复渲染（二者同高同行，
                        只是落在窗口控制按钮左侧——那里是窗口级的右端）；
                        带子容不下两端并排时也让位给内容流里的整行横幅 */}
                    {updateInfo && !hasTitleBar && inlineUpdate && (
                      <div className="titlebar-no-drag pointer-events-auto ml-auto">
                        <UpdateBanner info={updateInfo} onClose={() => setUpdateInfo(null)} variant="compact" />
                      </div>
                    )}
                  </div>
                </div>
              )}
              {/* 新版本提示横幅：窄档（无浮层带）或带子容不下并排时，占用内容首行 */}
              {updateInfo && !(hasTitleBar || inlineUpdate) && (
                <div className="pt-3">
                  <UpdateBanner info={updateInfo} onClose={() => setUpdateInfo(null)} />
                </div>
              )}
              <div className="relative flex-1 min-h-0">
                {/*
                  我的音乐常驻挂载（KEEP_ALIVE_ROUTE）：离开它（如进入歌曲详情、音乐库）时不卸载，
                  用 visibility 隐藏而非 display —— 布局尺寸与滚动容器全程保留，
                  虚拟列表不会因容器失焦归零而停摆，返回时零重建、零空白、滚动位置原样恢复。
                  只有这一个页面常驻：两个虚拟列表同时挂载会让内存与 ResizeObserver 翻倍。
                  注意与主屏（homeRoute：音乐库，无可用音源时为我的音乐）已解耦：
                  主屏不是常驻页，二者不要合并。
                */}
                <div
                  className={cn(
                    'h-full overflow-y-auto scrollbar-thin',
                    location.pathname !== KEEP_ALIVE_ROUTE && 'invisible',
                  )}
                >
                  <LibraryPage />
                </div>
                {/* 其他路由按需渲染，绝对定位铺满容器，与常驻的我的音乐层共存互不影响 */}
                {/* 桌面端详情页：滚动容器上延一条浮层带的高度（--titleband-h）到窗口顶，
                    裁切边移到窗口边界，内容阴影/光晕滚过带子下沿时不再形成横向断层线 */}
                {location.pathname !== KEEP_ALIVE_ROUTE && (
                  <div
                    className={cn(
                      'absolute left-0 right-0 bottom-0 overflow-y-auto scrollbar-thin',
                      isSongDetail && hasFloatingTopBar ? 'top-[calc(-1*var(--titleband-h))]' : 'top-0',
                    )}
                  >
                    <Routes>
                      {/* 路径模式全部取自 lib/routes（唯一事实源），此处不写字面量 */}
                      <Route path={ROUTES.root} element={<Navigate to={home} replace />} />
                      {/* 音乐库：推荐歌单 + 排行榜（在线发现入口）。它是主屏的首选，
                          但没有可用音源时主屏回落到我的音乐（homeRoute），此处按需挂载——
                          常驻页始终是我的音乐 */}
                      <Route path={ROUTES.hall} element={<MusicHallPage />} />
                      <Route path={ROUTE_PATHS.hallPlaylist} element={<MusicHallDetailPage />} />
                      <Route path={ROUTE_PATHS.hallToplist} element={<MusicHallDetailPage />} />
                      <Route path={ROUTES.liked} element={<LikedPage />} />
                      <Route path={ROUTES.recent} element={<RecentPage />} />
                      <Route path={ROUTES.settings} element={<SettingsPage />} />
                      <Route path={ROUTE_PATHS.playlist} element={<PlaylistPage />} />
                      <Route path={ROUTE_PATHS.songDetail} element={<SongDetailPage />} />
                    </Routes>
                  </div>
                )}
              </div>

              {/* Mineradio 悬浮胶囊控制台 — 全局唯一实例，所有页面（含歌曲详情）常驻，
                  避免详情页内嵌另一份播放条导致切换页面时播放条位置/宽度跳变 */}
              {/* 移动端：贴屏幕底部（safe-area），左右内缩与页面内容同轴（16px）。
                  旧值 8px 比内容窄一圈，胶囊两侧比列表多探出 8px，滚动时能看见两条
                  对不齐的边；宽度统一后播放条与封面/标题共用同一条视觉轴 */}
              <div
                className={cn(
                  'absolute left-1/2 -translate-x-1/2 z-30',
                  mobile
                    ? 'bottom-[calc(10px+env(safe-area-inset-bottom))] w-[calc(100%-32px)]'
                    : 'bottom-3 w-[clamp(360px,calc(100%-48px),640px)] wide:w-[clamp(360px,calc(100%-48px),720px)]',
                )}
              >
                {/* 播放队列浮层：挂在播放条容器内（右缘对齐播放条、悬浮其上），
                    主页面/详情页/全屏下都跟随居中的播放条，不贴窗口右缘 */}
                <QueueView />
                <PlayerBar
                  currentTrack={currentTrack}
                  volume={volume}
                  muted={muted}
                  repeatMode={repeatMode}
                  shuffleMode={shuffleMode}
                  onTogglePlay={handleTogglePlay}
                  onNext={handleNext}
                  onPrevious={handlePrevious}
                  onSeek={handleSeek}
                  onVolumeChange={handleVolumeChange}
                  onToggleMute={handleToggleMute}
                  onCyclePlayMode={handleCyclePlayMode}
                  onOpenNowPlaying={() => setMobileNowPlaying(true)}
                />
              </div>
            </div>

            {/* 右侧 Now Playing 瓷砖 — Liquid Glass 材质 */}
            {/* 不随 currentTrack / 路由卸载，而是宽度折叠动画：选中歌曲或进入详情页时
                直接卸载会让内容列宽度突变，居中的悬浮播放条瞬间横移（跳动）；
                折叠动画让播放条随布局平滑过渡。无歌曲时展示空态占位保持瓷砖常驻 */}
            {/* 两层门控，职责不同，都在这里说明白：
                ① 结构门 `!showMobileNav` —— 与左侧栏同源。左栏走抽屉时瓷砖也必须退场，
                   否则会出现「抽屉 + 常驻瓷砖」这种两边不搭的外壳。
                ② 宽度门 `hidden lg:block` —— 瓷砖自己的最小宽度要求：288px 固定列在
                   窄视口里会把内容列挤到不可读（900×700 的窄桌面、800×1280 的车机
                   竖屏都命中），此时不渲染瓷砖。
                对 768–1023 的移动端大屏：① 让瓷砖保留、② 把它藏掉，结果是「常驻侧栏
                + 无瓷砖」，与 1023px 以下的桌面窗口表现一致，不算参差。 */}
            {!showMobileNav && (
              <aside
                className={cn(
                  'flex-shrink-0 overflow-hidden transition-[width] duration-300 ease-apple',
                  // 与左侧栏一致：实色玻璃底 + 一条发丝边把区域边界钉死
                  'glass-regular glass-flush-top shadow-none border-l border-white/[0.07]',
                  currentTrack && !isSongDetail ? 'w-72' : 'w-0',
                  'hidden lg:block',
                )}
              >
                {/* pt 与左侧栏同理：玻璃面板铺到窗口顶，内容仍从浮层带下方开始 */}
                <div className={cn('w-72 h-full flex flex-col', hasFloatingTopBar && 'pt-[var(--titleband-h)]')}>
                  <div className="p-6 flex flex-col gap-4">
                    {/* 封面图 — 唯一使用 product-shadow 的地方，点击进入歌曲详情 */}
                    <button
                      onClick={() => currentTrack && openSongDetail(currentTrack.id)}
                      title={t('shell.chrome.songDetail')}
                      disabled={!currentTrack}
                      className="now-playing-cover relative aspect-square rounded-[18px] bg-white/[0.04] flex items-center justify-center overflow-hidden w-full cursor-pointer transition-transform duration-200 ease-apple hover:scale-[1.015] disabled:hover:scale-100"
                    >
                      <CoverImage
                        track={currentTrack}
                        alt={currentTrack?.title}
                        className="w-full h-full object-cover"
                      />
                    </button>

                    <div className="text-center">
                      <p className="font-display font-semibold truncate text-[17px] tracking-[-0.374px] text-white/95">
                        {currentTrack?.title || t('shell.chrome.nowPlayingEmpty')}
                      </p>
                      <p className="font-text text-[13px] text-white/65 truncate mt-1.5 tracking-[-0.16px]">
                        {currentTrack?.artist || t('shell.chrome.nowPlayingHint')}
                      </p>
                    </div>

                  </div>

                  {/* 不再叠加 px-4：LyricsView 自带 px-4，两层缩进会让 288px 的瓷砖
                      净宽只剩 224px，中文歌词每行被压到 16 字、几乎句句折行 */}
                  <div className="flex-1 overflow-hidden flex flex-col min-h-0 pt-0 pb-6">
                    <div className="flex-1 min-h-0">
                      {/* active：瓷砖进详情页只是宽度折叠（w-0 + overflow-hidden），组件仍
                          挂载。不告知的话详情页上会有两份歌词同时逐帧写填充与滚动，
                          而用户只看得到详情页那份。判定复用同一个 isSongDetail，
                          与本 aside 的 w-72/w-0 切换同源，不会漂移。 */}
                      <LyricsView
                        active={!isSongDetail && asideVisible}
                        onLineClick={(time) => usePlayerStore.getState().seekTo(time)}
                      />
                    </div>
                  </div>
                </div>
              </aside>
            )}
          </div>
        </main>
      </div>

      {/* 移动端全屏 Now Playing 视图 */}
      {mobile && (
        <MobileNowPlaying open={nowPlayingOpen} onClose={() => setMobileNowPlaying(false)} />
      )}

      {/* 移动端文件夹选择器：在 App 层全局渲染，LibraryPage 与 SettingsPage 共用 */}
      {mobile && (
        <MobileFolderPicker
          open={folderPickerOpen}
          onSelected={handleFolderSelected}
          onClose={handleFolderPickerClose}
          {...(folderPickerText ?? {})}
        />
      )}

      {/* 移动端存储权限引导：扫描需要「音乐和音频」权限（或「所有文件访问」）时显示 */}
      {mobile && needsStoragePermission && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm px-6">
          <div className="w-full max-w-[340px] rounded-ds-card bg-canvas-paper border border-white/10 p-6 flex flex-col items-center text-center shadow-ds-dropdown">
            <div className="w-14 h-14 rounded-full bg-mint/10 border border-mint/20 flex items-center justify-center mb-4">
              <ShieldAlert className="h-7 w-7 text-mint-text" strokeWidth={1.6} />
            </div>
            <h2 className="font-display text-[17px] font-bold text-white/95 tracking-[-0.3px]">
              {t('shell.permission.title')}
            </h2>
            <p className="font-text text-[13px] text-white/65 leading-relaxed mt-2 mb-6 tracking-[-0.15px]">
              {t('shell.permission.description')}
            </p>
            <button
              onClick={handleGrantStoragePermission}
              className="w-full h-11 rounded-full bg-mint text-mint-fg font-semibold text-[14px] active:scale-[0.98] transition"
            >
              {t('shell.permission.grant')}
            </button>
            <button
              onClick={() => setNeedsStoragePermission(false)}
              className="w-full h-10 mt-2 text-white/50 text-[13px] hover:text-white/85 active:scale-[0.98] transition"
            >
              {t('shell.permission.later')}
            </button>
          </div>
        </div>
      )}

      {/* 加密音频提示弹窗：扫描到平台的加密下载（QQ 音乐 mflac/mgg 等）后自动弹出，
          提示「需要重新下载一份可播放的版本」。不做解密，走的是用户自己的音源 */}
      <EncryptedAudioDialog
        open={encryptedDialogOpen}
        onOpenChange={(open) => (open ? openEncryptedDialog() : closeEncryptedDialog())}
      />

      {/* 一键配对的应答方确认框：挂在根部而不是同步面板里，用户在任何页面都能确认
          （对端点「配对」时，本机用户未必正停在「设置 → 插件 → 歌单同步」） */}
      <LanPairDialogHost />
    </div>
  )
}

export default function App() {
  return <AppLayout />
}
