import { contextBridge, ipcRenderer } from 'electron'
import type {
  LanPairPeer,
  LanPairRequest,
  LanPairRespondResult,
  LanPairStartResult,
  LanPeerInfo,
  LanSyncStatus,
  LanSyncTarget,
  LibrarySourceConfig,
  LoggingRendererApi,
  LyricsSearchOptions,
  LyricsSearchResult,
  OnlineSearchOptions,
  OnlineTrackSearchResult,
  StoragePluginMeta,
  SyncSecrets,
  SyncSnapshot,
} from '@aurora/shared'
// 纯类型位置：`import type` 在编译后完全擦除，不产生 require。
// 沙箱 preload 不能 require 相对路径模块，但类型导入是安全的（同下方 LOG_CHANNELS 的用法）。
import type { StorageCredentialState } from './ipc/storageCredentials'
import type { SyncCredentialState } from './ipc/syncCredentials'
import type { SyncFetchRequest, SyncFetchResponse } from './ipc/lanSync'

/**
 * 日志通道名的本地副本 —— 只在这里存在，原因是**沙箱 preload 不能 require 共享包**。
 *
 * 本文件的唯一运行期依赖是 `electron`（见 createWindow 的 webPreferences 注释：
 * sandbox:true 下只保证 contextBridge + ipcRenderer 可用）。沙箱 preload 的
 * `require` 只认 electron 与 events/timers/url 这几个内建模块，也无法 require 相对
 * 路径的本地文件 —— 所以既不能 `import { LOG_IPC } from '@aurora/shared'`
 * （会编译成 require("@aurora/shared")，启动即抛错、整个 electronAPI 消失），
 * 也不能把这张表拆到另一个文件里。
 *
 * 防漂移靠两道机器检查，而不是靠人记住：
 * 1. `satisfies typeof import('@aurora/shared').LOG_IPC` —— 类型级，逐字比对。
 *    少写、多写、写错任何一个通道名都**编译失败**；`typeof import(...)` 是纯类型
 *    位置，会被完全擦除，不产生任何 require（已核对编译产物 dist-electron/preload.js）。
 * 2. `logging/__tests__/preloadChannels.test.ts` 扫描本文件源码，把这张表与
 *    `LOG_IPC` 逐字比对 —— 覆盖「类型断言被人顺手改成宽类型」这类回退。
 */
const LOG_CHANNELS = {
  bundle: 'logging:bundle',
  exportFile: 'logging:export',
  reveal: 'logging:reveal',
  info: 'logging:info',
  record: 'logging:record',
} as const satisfies typeof import('@aurora/shared').LOG_IPC

const electronAPI = {
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFolder'),
  readDir: (dirPath: string) => ipcRenderer.invoke('fs:readDir', dirPath),
  readFile: (filePath: string): Promise<ArrayBuffer> => ipcRenderer.invoke('fs:readFile', filePath),
  scanFolder: (folderPath: string): Promise<any[]> => ipcRenderer.invoke('scan:start', folderPath),
  getUserDataPath: (): Promise<string> => ipcRenderer.invoke('app:getUserDataPath'),
  // 系统环境：发行版包格式（rpm/deb）与当前安装形态（AppImage/系统包/便携），
  // 供渲染层在「检查更新」时挑选匹配当前系统的安装包
  getSystemInfo: (): Promise<{
    platform: string
    arch: string
    distroId: string | null
    distroName: string | null
    pkgFamily: 'rpm' | 'deb' | 'unknown'
    installKind: 'appimage' | 'system-package' | 'portable' | 'unknown'
  }> => ipcRenderer.invoke('system:getInfo'),
  // 内置软件更新：主进程流式下载安装包到「下载」目录（进度经事件推送），
  // 下载完成后可直接启动安装器（exe）/ 新版本（AppImage），或打开终端执行
  // sudo 覆盖安装命令（deb/rpm）。url/altUrls 只接受 GitHub release 资源直链
  // 与白名单加速链接；altUrls 为候选加速源，主进程在直连失败时依次降级重试；
  // expectedSize / expectedDigest 来自 release API（assets[].size / digest），
  // 由主进程在下载完成后校验安装包完整性与内容。
  updater: {
    download: (
      url: string,
      kind: string,
      altUrls?: string[],
      expectedSize?: number | null,
      expectedDigest?: string | null
    ): Promise<{ filePath: string }> =>
      ipcRenderer.invoke('updater:download', url, kind, altUrls ?? [], expectedSize ?? null, expectedDigest ?? null),
    cancel: (): Promise<void> => ipcRenderer.invoke('updater:cancel'),
    // 在文件管理器中定位安装包
    reveal: (filePath: string): Promise<void> => ipcRenderer.invoke('updater:reveal', filePath),
    install: (filePath: string, kind: string): Promise<{ action: 'launched' | 'terminal' | 'none'; command?: string }> =>
      ipcRenderer.invoke('updater:install', filePath, kind),
    onProgress: (
      callback: (payload: { received: number; total: number | null; speed: number | null }) => void
    ) => {
      const handler = (
        _event: unknown,
        payload: { received: number; total: number | null; speed: number | null }
      ) => callback(payload)
      ipcRenderer.on('updater:progress', handler)
      return () => ipcRenderer.removeListener('updater:progress', handler)
    },
    // 下载线路说明（系统代理 / 直连）：下载开始时推一次，供界面解释「为什么慢」
    onRoute: (callback: (payload: { label: string; proxy: string | null }) => void) => {
      const handler = (_event: unknown, payload: { label: string; proxy: string | null }) => callback(payload)
      ipcRenderer.on('updater:route', handler)
      return () => ipcRenderer.removeListener('updater:route', handler)
    },
    onDone: (callback: (payload: { filePath: string; kind: string }) => void) => {
      const handler = (_event: unknown, payload: { filePath: string; kind: string }) => callback(payload)
      ipcRenderer.on('updater:done', handler)
      return () => ipcRenderer.removeListener('updater:done', handler)
    },
    onError: (callback: (message: string) => void) => {
      const handler = (_event: unknown, message: string) => callback(message)
      ipcRenderer.on('updater:error', handler)
      return () => ipcRenderer.removeListener('updater:error', handler)
    },
  },
  getAllTracks: (): Promise<any[]> => ipcRenderer.invoke('db:getAllTracks'),
  // ─── 媒体库来源（WebDAV 网络存储）───
  // syncLibrarySources 把来源配置（含口令）交给主进程保管：播放时主进程按
  // sourceId 带鉴权代理远端请求，渲染层与数据库都不会出现远端口令
  syncLibrarySources: (sources: LibrarySourceConfig[]): Promise<void> =>
    ipcRenderer.invoke('library-source:sync', sources),
  probeLibrarySource: (sourceId: string): Promise<{ ok: boolean; message: string; sample?: string[] }> =>
    ipcRenderer.invoke('library-source:probe', sourceId),
  scanLibrarySource: (
    sourceId: string
  ): Promise<{ tracks: any[]; complete: boolean; failedDirs: number }> =>
    ipcRenderer.invoke('library-source:scan', sourceId),
  removeLibrarySource: (sourceId: string): Promise<any[]> =>
    ipcRenderer.invoke('library-source:remove', sourceId),
  // ─── 存储来源口令（主进程 safeStorage 加密落盘，渲染层永不拿原文）───
  // 只回「有没有」与「本机能否加密」这类状态；口令文本框的值单向往主进程送。
  saveStorageCredential: (
    sourceId: string,
    payload: Record<string, string>
  ): Promise<{ ok: boolean } & StorageCredentialState> =>
    ipcRenderer.invoke('library-source:credential:save', sourceId, payload),
  storageCredentialState: (sourceId: string): Promise<StorageCredentialState> =>
    ipcRenderer.invoke('library-source:credential:state', sourceId),
  clearStorageCredential: (sourceId: string): Promise<{ ok: boolean } & StorageCredentialState> =>
    ipcRenderer.invoke('library-source:credential:clear', sourceId),
  // 可添加的存储协议（纯数据 meta + 声明式 fields），供设置页通用渲染表单
  listStoragePlugins: (): Promise<StoragePluginMeta[]> =>
    ipcRenderer.invoke('storage-plugin:list'),
  // 从曲库移除扫描目录：主进程删除该目录下的曲目记录并返回移除后的全库列表
  removeFolder: (folderPath: string): Promise<any[]> => ipcRenderer.invoke('library:removeFolder', folderPath),
  // 从曲库移除单曲：只删记录与封面缓存，**不删磁盘上的音频文件**；返回移除后的全库
  removeTrack: (trackId: string): Promise<any[]> => ipcRenderer.invoke('library:removeTrack', trackId),
  // 删除歌曲：音频文件移入系统回收站，成功后才删曲库记录，返回移除后的全库。
  // 与 removeTrack（只删记录、文件保留）是两件事，刻意不合并成带 flag 的通道。
  trashTrack: (trackId: string): Promise<{ ok: boolean; reason?: string; detail?: string; remaining?: any[] }> =>
    ipcRenderer.invoke('library:trashTrack', trackId),
  // 在文件管理器中定位曲目：入参是**曲目 id**而不是路径 —— 主进程按 id 反查 path，
  // 渲染层因此拿不到「定位任意本机文件」的能力（理由见 ipc/libraryActions.ts）
  showItemInFolder: (trackId: string): Promise<boolean> =>
    ipcRenderer.invoke('shell:showItemInFolder', trackId),
  getTrack: (id: string): Promise<any | null> => ipcRenderer.invoke('tracks:get', id),
  // 把主进程刚下载好的单个文件解析入库（「加密文件 → 按名重下」链路的收尾步骤）。
  // 下载目录未必在用户的扫描目录里，缺这条通道的表现是「提示下载成功，曲库却找不到
  // 这首歌」；入参是路径而非曲目对象，绝对路径与扩展名白名单由主进程把关。
  importAudioFile: (filePath: string): Promise<any | null> =>
    ipcRenderer.invoke('library:importFile', filePath),
  // 「加密音频批量替换」的替换那一半：把原加密文件移入回收站。
  // 与 showItemInFolder 同一套信任边界思路 —— 主进程不按「渲染层说删就删」办事，
  // 而是自己复核：路径在已扫描目录内、文件名带平台加密标记，才交给 shell.trashItem。
  // 返回结构而不是抛错：批量场景要逐条记账，一条失败不该打断整批。
  trashEncryptedSource: (filePath: string): Promise<{ ok: boolean; reason?: string; detail?: string }> =>
    ipcRenderer.invoke('library:trashEncryptedSource', filePath),
  // 按需补齐封面（扫描时为提速跳过了嵌入图片，UI 需要时单独提取）；
  // fallback 为不在曲库的曲目（在线快照）的元信息兜底，见主进程 covers:ensure
  ensureCover: (id: string, fallback?: unknown): Promise<string | null> =>
    ipcRenderer.invoke('covers:ensure', id, fallback),
  // 在线补齐封面（文件无内嵌封面时按标题/艺术家搜索在线歌源）
  fetchOnlineCover: (id: string, options?: OnlineSearchOptions, fallback?: unknown): Promise<string | null> =>
    ipcRenderer.invoke('covers:fetchOnline', id, options, fallback),
  saveCover: async (coverData: ArrayBuffer, trackId: string): Promise<string> => {
    return ''
  },
  saveLyrics: async (lyrics: string, trackId: string): Promise<string> => {
    return ipcRenderer.invoke('lyrics:save', lyrics, trackId)
  },
  readLyrics: async (trackId: string): Promise<string | null> => {
    return ipcRenderer.invoke('lyrics:read', trackId)
  },
  searchLyrics: async (
    query: string,
    artist?: string,
    album?: string,
    duration?: number,
    options?: LyricsSearchOptions
  ): Promise<LyricsSearchResult | null> => {
    return ipcRenderer.invoke('lyrics:search', query, artist, album, duration, options)
  },
  searchOnlineTracks: async (
    query: string,
    options?: OnlineSearchOptions
  ): Promise<OnlineTrackSearchResult[]> => {
    return ipcRenderer.invoke('tracks:searchOnline', query, options)
  },
  // 洛雪音源（kind='lx'）：脚本宿主在主进程执行（宿主依赖含函数、且渲染进程直连上游会被 CORS 拦）。
  // source 为渲染层持有的音源配置（含 sourceUrl 与可选的 script 源码）；
  // resolveUrl 回喂脚本返回的定位信息（lx: { sourceId, platform, meta }）取直链。
  lxSource: {
    fetchScript: (url: string, force?: boolean): Promise<string> =>
      ipcRenderer.invoke('lx:fetchScript', url, force),
    inspect: (source: unknown, force?: boolean): Promise<unknown> =>
      ipcRenderer.invoke('lx:inspect', source, force),
    search: (source: unknown, query: string, limit?: number): Promise<unknown[]> =>
      ipcRenderer.invoke('lx:search', source, query, limit),
    resolveUrl: (ref: unknown, source: unknown, quality?: string): Promise<{ url: string; quality: string }> =>
      ipcRenderer.invoke('lx:resolveUrl', ref, source, quality),
    clearCache: (): Promise<void> => ipcRenderer.invoke('lx:clearCache'),
  },
  // 插件层：音源插件（协议源 / 洛雪脚本 / 汽水音乐…）的能力调用与登录凭证。
  // 凭证类通道只回状态、不回内容 —— 凭证的读写全部留在主进程（safeStorage 加密）。
  // 主进程执行的理由与 lxSource 一致，另加一条：汽水上游对带 Origin 的请求返回 403，
  // 而渲染进程的 fetch 必带 Origin。
  plugins: {
    list: (): Promise<unknown[]> => ipcRenderer.invoke('plugin:list'),
    probe: (pluginId: string, config: unknown): Promise<unknown> =>
      ipcRenderer.invoke('plugin:probe', pluginId, config),
    search: (
      pluginId: string,
      config: unknown,
      query: string,
      quality?: string
    ): Promise<unknown[]> => ipcRenderer.invoke('plugin:search', pluginId, config, query, quality),
    resolveTrack: (
      pluginId: string,
      config: unknown,
      ref: unknown,
      quality?: string
    ): Promise<unknown> => ipcRenderer.invoke('plugin:resolveTrack', pluginId, config, ref, quality),
    userPlaylists: (pluginId: string, config: unknown): Promise<unknown[]> =>
      ipcRenderer.invoke('plugin:userPlaylists', pluginId, config),
    playlistTracks: (pluginId: string, config: unknown, playlistId: string): Promise<unknown[]> =>
      ipcRenderer.invoke('plugin:playlistTracks', pluginId, config, playlistId),
    login: (pluginId: string, rawInput: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('plugin:login', pluginId, rawInput),
    authState: (pluginId: string): Promise<unknown> =>
      ipcRenderer.invoke('plugin:authState', pluginId),
    logout: (pluginId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('plugin:logout', pluginId),

    // ─── 插件的安装 / 卸载 / 目录（声明式插件） ───
    // 与上面的「执行」通道分开：这一组会改动磁盘，入参含文件路径与 URL。
    // 校验（清单结构、id 冲突、权限、主机白名单）全部在主进程完成，
    // 渲染层只负责展示与确认（见 ipc/pluginInstall.ts）。
    catalog: (locale?: string): Promise<unknown> => ipcRenderer.invoke('plugin:catalog', locale),
    // 本次启动的插件加载报告：渲染层启动后拉一次，据此提示"有插件没加载起来"。
    // 用拉取而不是主进程 push —— 窗口与 React 挂载都晚于挂载插件，push 会丢。
    startup: (): Promise<unknown> => ipcRenderer.invoke('plugin:startup'),
    pickManifest: (): Promise<string | null> => ipcRenderer.invoke('plugin:pickManifest'),
    installFromFile: (filePath: string, locale?: string): Promise<unknown> =>
      ipcRenderer.invoke('plugin:installFromFile', filePath, locale),
    installFromUrl: (url: string, expectedSha256?: string, locale?: string): Promise<unknown> =>
      ipcRenderer.invoke('plugin:installFromUrl', url, expectedSha256, locale),
    uninstall: (pluginId: string, locale?: string): Promise<unknown> =>
      ipcRenderer.invoke('plugin:uninstall', pluginId, locale),
    openDir: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('plugin:openDir'),
    removeBroken: (dirPath: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke('plugin:removeBroken', dirPath),

    // ─── 插件启停 ───
    // 与卸载分开：卸载删磁盘（连带凭证与脚本正文），启停只改运行期门禁，
    // 内置插件也能停用。返回的是**落盘之后**的真实状态，UI 不乐观翻转。
    setPluginEnabled: (pluginId: string, enabled: boolean): Promise<unknown> =>
      ipcRenderer.invoke('plugin:setEnabled', pluginId, enabled),
    listDisabledPlugins: (): Promise<unknown> => ipcRenderer.invoke('plugin:disabled'),
  },
  // ─── 歌单同步 ────────────────────────────────────────────────────
  // 两块分开：
  // - `sync`   配置级凭据（WebDAV 口令等）。写入后只回状态，读取是**给渲染层的**：
  //            同步引擎需要口令才能拼 header，所以这条通道回明文（见 ipc/syncCredentials.ts）。
  // - `lanSync` 局域网服务：配对码由主进程持有，日志/广播/事件里都不出现；
  //            服务默认关闭，必须显式 setEnabled(true) 才监听端口。
  // 通道表与 docs/playlist-sync.md §15.3 一字不差（preloadApi.test.ts 有机器检查）。
  sync: {
    device: (): Promise<{ deviceId: string; deviceName: string }> =>
      ipcRenderer.invoke('sync:device'),
    saveCredential: (configId: string, payload: unknown): Promise<SyncCredentialState> =>
      ipcRenderer.invoke('sync:credential:save', configId, payload),
    credentialState: (configId: string): Promise<SyncCredentialState> =>
      ipcRenderer.invoke('sync:credential:state', configId),
    clearCredential: (configId: string): Promise<void> =>
      ipcRenderer.invoke('sync:credential:clear', configId),
    getCredential: (configId: string): Promise<SyncSecrets | null> =>
      ipcRenderer.invoke('sync:credential:get', configId),
    // 主进程代发 HTTP：打包形态渲染层 origin 是 file://，WebDAV 的
    // PROPFIND/PUT/MKCOL 会触发 CORS 预检且对端不回 ACAO，只能由主进程发。
    // 返回结构见 SyncFetchResponse（3xx 原样返回，不跟随重定向）。
    fetch: (request: SyncFetchRequest): Promise<SyncFetchResponse> =>
      ipcRenderer.invoke('sync:fetch', request),
  },
  lanSync: {
    status: (): Promise<LanSyncStatus> => ipcRenderer.invoke('lan:status'),
    setEnabled: (enabled: boolean): Promise<LanSyncStatus> =>
      ipcRenderer.invoke('lan:setEnabled', enabled),
    rotateCode: (): Promise<LanSyncStatus> => ipcRenderer.invoke('lan:rotateCode'),
    discover: (timeoutMs?: number): Promise<LanPeerInfo[]> =>
      ipcRenderer.invoke('lan:discover', timeoutMs),
    publish: (snapshot: SyncSnapshot): Promise<void> => ipcRenderer.invoke('lan:publish', snapshot),
    pull: (target: LanSyncTarget): Promise<SyncSnapshot[]> => ipcRenderer.invoke('lan:pull', target),
    push: (target: LanSyncTarget, snapshot: SyncSnapshot): Promise<void> =>
      ipcRenderer.invoke('lan:push', target, snapshot),
    takeInbox: (): Promise<SyncSnapshot[]> => ipcRenderer.invoke('lan:takeInbox'),
    // ─── 一键配对（docs/playlist-sync.md §16）───
    // 密码学与网络全在主进程：这里的入参只有「对端是谁」和「点允许还是拒绝」，
    // 换回来的对端配对码**不经过渲染层**，由 adoptPairedCode 直接落进配置的凭证槽。
    pairStart: (peer: LanPairPeer): Promise<LanPairStartResult> =>
      ipcRenderer.invoke('lan:pairStart', peer),
    pairRespond: (pairId: string, accept: boolean): Promise<LanPairRespondResult> =>
      ipcRenderer.invoke('lan:pairRespond', pairId, accept),
    pairCancel: (pairId?: string): Promise<void> => ipcRenderer.invoke('lan:pairCancel', pairId),
    adoptPairedCode: (configId: string, deviceId: string): Promise<boolean> =>
      ipcRenderer.invoke('lan:adoptPaired', configId, deviceId),
    // 事件订阅：返回退订函数（与 onInbox 同形）。
    // onPairRequest → 弹「允许 / 拒绝」确认框；onPaired → 建配置 + adoptPairedCode。
    onPairRequest: (callback: (request: LanPairRequest) => void): (() => void) => {
      const handler = (_event: unknown, request: LanPairRequest) => callback(request)
      ipcRenderer.on('lan:pairRequest', handler)
      return () => ipcRenderer.removeListener('lan:pairRequest', handler)
    },
    onPaired: (callback: (peer: LanPairPeer) => void): (() => void) => {
      const handler = (_event: unknown, peer: LanPairPeer) => callback(peer)
      ipcRenderer.on('lan:paired', handler)
      return () => ipcRenderer.removeListener('lan:paired', handler)
    },
    // 事件订阅：返回退订函数（与 onTracksScanned 等一致，React effect 里直接 return）。
    // 事件只是「有新快照了」的提示，真正取走仍走 takeInbox（取走即清空）。
    onInbox: (callback: (snapshots: SyncSnapshot[]) => void): (() => void) => {
      const handler = (_event: unknown, snapshots: SyncSnapshot[]) => callback(snapshots)
      ipcRenderer.on('lan:inbox', handler)
      return () => ipcRenderer.removeListener('lan:inbox', handler)
    },
  },
  // 自有服务协议的单曲取址（按源内 id 取直链）：与在线搜索同理在主进程执行
  // （渲染进程直连上游会被 CORS 拦），渲染层只拿结果；失败时返回带原因的结果，
  // 由调用方回落按名搜索，不抛错。
  onlineTrack: {
    resolveById: (source: unknown, songId: string, quality?: string): Promise<unknown> =>
      ipcRenderer.invoke('tracks:resolveById', source, songId, quality),
  },
  // 在线音乐（推荐歌单 / 榜单）：与在线搜索同理，主进程执行、渲染层只拿结果。
  // source 为渲染层选定的音源（应用不内置源，配置由用户持有）
  musicHall: {
    recommendPlaylists: (source: unknown, options?: unknown): Promise<unknown[]> =>
      ipcRenderer.invoke('hall:recommend', source, options),
    toplistGroups: (source: unknown, options?: unknown): Promise<unknown[]> =>
      ipcRenderer.invoke('hall:toplists', source, options),
    toplistSongs: (source: unknown, options?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('hall:toplistSongs', source, options),
  },
  // 下载在线歌曲：主进程拉流写盘（渲染进程 fetch 会被歌源 CORS 拦截），
  // headers 来自歌源配置的附加请求头，保证下载请求与搜索请求一致；
  // downloadDir 为用户配置的默认下载目录，传了则免保存对话框直存；
  // album/coverUrl 由主进程在下载后嵌入文件（文本标签 + 封面）
  downloadOnlineTrack: async (
    track: { audioUrl: string; title: string; artist?: string; album?: string; coverUrl?: string },
    headers?: Record<string, string>,
    downloadDir?: string
  ): Promise<{ savedPath: string }> => {
    return ipcRenderer.invoke('tracks:download', track, headers, downloadDir)
  },
  // 挂起 / 恢复「目录监听 → 自动重扫」：批量替换加密音频期间调用，
  // 否则每下载完一首都会让 watcher 触发一次整库重扫，与下载抢磁盘 IO。
  // 恢复时主进程对挂起期间变动过的目录各补一次扫描，所以下载产物照样会进库。
  setWatchSuspended: (suspended: boolean): Promise<void> =>
    ipcRenderer.invoke('scan:setWatchSuspended', suspended),
  // 媒体缓存（音频 + 封面 + 歌词共用一份容量）：命中返回 aurora-cache:// 地址；
  // 未命中返回 null 并由主进程后台拉流写缓存（本次仍用原始地址，下次即命中）
  audioCache: {
    resolve: (req: { url: string; key: string; headers?: Record<string, string> }): Promise<{ src: string | null }> =>
      ipcRenderer.invoke('cache:resolve', req),
    resolveCover: (req: { url: string; key: string; headers?: Record<string, string> }): Promise<{ src: string | null }> =>
      ipcRenderer.invoke('cache:resolveCover', req),
    configure: (opts: { limitMB: number }): Promise<void> => ipcRenderer.invoke('cache:configure', opts),
    usage: (): Promise<{ usedBytes: number; count: number }> => ipcRenderer.invoke('cache:usage'),
    clear: (): Promise<void> => ipcRenderer.invoke('cache:clear'),
  },
  getMetadata: async (filePath: string) => {
    return ipcRenderer.invoke('fs:readFile', filePath)
  },
  windowControls: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke('window:isMaximized'),
  },
  // 语言同步：渲染层是语言的权威来源（用户可选「跟随系统」或指定语言，只有它知道最终结果）。
  // I18nProvider 在语言确定后单向推给主进程，主进程据此渲染托盘菜单、原生对话框标题、
  // 通知正文与错误文案。用单向 send 而非 invoke：主进程没有回执需求，也不需要渲染层
  // 去处理一个可能被拒绝的 Promise。
  i18n: {
    setLocale: (locale: string): void => {
      ipcRenderer.send('i18n:set-locale', locale)
    },
  },
  // 日志：读全量包 / 导出到下载目录 / 在文件管理器中定位 / 目录状态，
  // 外加一条单向的「渲染层记录 → 主进程落盘」通道。
  //
  // 形状不在这里手写：`satisfies LoggingRendererApi` 让 shared 的契约类型成为唯一真源。
  // preload 在主进程侧编译（CJS）、调用方在渲染层编译（ESM），两边不共享类型推导链，
  // 一旦这里手抄一份，字段漂移只会在运行期炸 —— 而这条路径只在「用户来要日志」
  // 的那一刻被走到，静默失败等于整套日志系统白做。
  //
  // 通道名取自文件顶部的 LOG_CHANNELS（类型级钉死等于 shared 的 LOG_IPC）。
  // 渲染层的 `LoggingRendererApi` 形状由 import type 约束，不产生运行期依赖。
  logging: {
    bundle: () => ipcRenderer.invoke(LOG_CHANNELS.bundle),
    exportFile: () => ipcRenderer.invoke(LOG_CHANNELS.exportFile),
    reveal: (filePath: string): Promise<void> => ipcRenderer.invoke(LOG_CHANNELS.reveal, filePath),
    info: () => ipcRenderer.invoke(LOG_CHANNELS.info),
    // 记录通道用 send：渲染层每条 console 都会走它，等回执只会在高频路径上堆 Promise。
    // 主进程侧同样不回执（见 ipc/logging.ts 的 ipcMain.on），语义一致。
    record: (payload) => {
      ipcRenderer.send(LOG_CHANNELS.record, payload)
    },
  } satisfies LoggingRendererApi,
  getBounds: (): Promise<{ x: number; y: number; width: number; height: number } | null> =>
    ipcRenderer.invoke('window:getBounds'),
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke('window:setBounds', bounds),
  onTracksScanned: (callback: (tracks: any[]) => void) => {
    const handler = (_event: unknown, tracks: any[]) => callback(tracks)
    ipcRenderer.on('scan:complete', handler)
    return () => ipcRenderer.removeListener('scan:complete', handler)
  },
  onTrackScanned: (callback: (track: any) => void) => {
    const handler = (_event: unknown, track: any) => callback(track)
    ipcRenderer.on('track:scanned', handler)
    return () => ipcRenderer.removeListener('track:scanned', handler)
  },
  onScanError: (callback: (error: { folder: string; message: string }) => void) => {
    const handler = (_event: unknown, error: { folder: string; message: string }) => callback(error)
    ipcRenderer.on('scan:error', handler)
    return () => ipcRenderer.removeListener('scan:error', handler)
  },
  // 扫描时发现目录已从磁盘删除：主进程已清理其曲目，渲染进程据此移除该扫描目录条目
  onFolderMissing: (callback: (payload: { folder: string; removed: number }) => void) => {
    const handler = (_event: unknown, payload: { folder: string; removed: number }) => callback(payload)
    ipcRenderer.on('scan:folder-missing', handler)
    return () => ipcRenderer.removeListener('scan:folder-missing', handler)
  },
  // 扫描到平台加密音频（QQ 音乐等「下载到本机」的密文，扩展名合法但内容不是音频
  // 容器，解析必失败）：主进程在解析失败处判定后推 scan:encrypted，渲染层据此提示
  // 「用音源重下一份明文副本」。缺这条桥接时渲染层的订阅会静默降级为空操作，
  // 功能等于不存在且不报错（通道一致性由 ipc/__tests__/preloadApi.test.ts 把关）。
  onEncryptedFile: (callback: (file: any) => void) => {
    const handler = (_event: unknown, file: any) => callback(file)
    ipcRenderer.on('scan:encrypted', handler)
    return () => ipcRenderer.removeListener('scan:encrypted', handler)
  },
  // 一次扫描结束时上报「本次仍然存在的加密文件全量清单」（scan:encrypted 是逐条增量，
  // 这条是收尾对账）。渲染层的待处理列表只增不减：文件被替换掉或被用户自己删了以后，
  // 逐条事件不会再来一条「它没了」，只能靠这份清单把幽灵行销掉 —— 否则点替换会为
  // 一个已不存在的文件再下一次重复歌。按 folder 区分：一次扫一个目录。
  onEncryptedScanComplete: (callback: (payload: { folder: string; paths: string[] }) => void) => {
    const handler = (_event: unknown, payload: { folder: string; paths: string[] }) => callback(payload)
    ipcRenderer.on('scan:encrypted-complete', handler)
    return () => ipcRenderer.removeListener('scan:encrypted-complete', handler)
  },
  onMediaControl: (callback: (action: string) => void) => {
    const handler = (_event: unknown, action: string) => callback(action)
    ipcRenderer.on('media-control', handler)
    return () => ipcRenderer.removeListener('media-control', handler)
  },
  updateMprisMetadata: (track: any, isPlaying: boolean) => {
    ipcRenderer.send('mpris:updateMetadata', track, isPlaying)
  },
  // ─── 音频焦点（与其他播放器互斥）─────────────────────────────────────
  // 「本应用此刻是否在出声」只有渲染层知道（Howl / 原生引擎都在那边），所以是单向上报：
  // 高频、无需回执，用 send 而不是 invoke。
  // 开关切换需要回执（平台不支持时前端要提示），走 invoke。
  // 通道名与主进程 `audioFocus/types.ts` 的 AUDIO_FOCUS_CHANNELS 一一对应；
  // 沙箱 preload 不能 require 相对路径模块，所以这里只能写字面量（与本文件
  // LOG_CHANNELS 的处境相同，改动时两边一起改）。
  setAudioFocusEnabled: (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke('audio-focus:enable', enabled),
  reportPlaybackState: (isPlaying: boolean): void => {
    ipcRenderer.send('audio-focus:ours', isPlaying)
  },
  isMaximized: false,
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)

export type ElectronAPI = typeof electronAPI
