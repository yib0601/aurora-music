import { Filesystem, Directory, FileInfo as CapFileInfo } from '@capacitor/filesystem'
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { setCustomFetch, createSettleRescanScheduler } from '@aurora/shared'
import type { LanPairPeer, LanPairRequest, LanSyncBridge, SyncSnapshot } from '@aurora/shared'
import { createNativeFetch } from './nativeFetch'
import type {
  PlatformInterface,
  FileInfo,
  AudioMetadata,
  WindowControls,
  OnlineTrackSearchResult,
  OnlineSearchOptions,
  SourceProbeInput,
  SourceProbeResult,
  LyricsSearchOptions,
  LyricsSearchResult,
  FolderPickerOptions,
  Track,
  RecommendPlaylist,
  ToplistGroup,
  ToplistDetail,
  MusicHallOptions,
  MusicHallSource,
  LibrarySourceConfig,
  StoragePluginMeta,
  StorageCredentialState,
} from '@/types'
import { MobileDatabase } from './database'
import {
  scanFolder as mobileScanFolder,
  importAudioFile as mobileImportAudioFile,
  readLyricsFile,
  saveLyricsFile,
} from './scanner'
import { searchOnlineTracks, searchLyrics } from './online'
import {
  hostContextOf,
  resolveTrackAudioViaPlugin,
  resolveTrackAudioAcrossScriptSources,
  recommendViaPlugin,
  toplistsViaPlugin,
  toplistDetailViaPlugin,
} from '@aurora/shared'
import type { PluginGateway } from '../index'
import type { AudioFocusYieldBehavior, OnlineSourceConfig, EncryptedAudioFile } from '@aurora/shared'
import {
  clearMobileMediaCache,
  configureMobileMediaCache,
  getMobileCacheUsage,
  resolveMobileCachedAudio,
  resolveMobileCachedCover,
} from './mediaCache'
import {
  fetchLxScript,
  inspectLxSource,
  inspectLxSourceInSandbox,
  installMobileLxHost,
} from './lxHost'
import {
  sanitizeFileName,
  isEncryptedAudioName,
  inferAudioExtFromUrl,
  embedCoverIntoAudio,
  detectImageMime,
  encodeFilePathToUrl,
  sniffAudioContainer,
} from '@aurora/shared'
import {
  auroraError,
  auroraProbeToResult,
  lxInspectionToProbe,
  parseSourceInput,
  probeAuroraService,
  sourceSongIdOf,
  unavailableProbe,
} from '@aurora/shared'
import { appTranslate } from '@/i18n'
import { renderErrorMessage } from '@/lib/utils'
import {
  requestMediaPermissions,
  checkAllFilesAccess,
  openAllFilesAccessSettings,
} from '@/services/permission'
import { createMobileLogging, type MobileLoggingApi } from './logging'
import {
  clearStorageCredential,
  listMobileStoragePlugins,
  ensureStorageCoverForTrack,
  probeLibrarySource as probeMobileLibrarySource,
  removeLibrarySource as removeMobileLibrarySource,
  resolveStorageAudio as resolveMobileStorageAudio,
  saveStorageCredential,
  scanLibrarySource as scanMobileLibrarySource,
  storageCredentialState,
  syncLibrarySources as syncMobileLibrarySources,
} from './storage'
import { currentLocale } from '@/stores/localeStore'
import { APP_VERSION } from '@/services/update.service'
import { base64ToUint8Array, uint8ArrayToBase64 } from './base64'
import { ensureEmbeddedCoverForTrack, ensureOnlineCoverForTrack } from './localCover'
import { nativeSetAudioFocusBehavior } from '@/services/mediaSession'
import {
  createMobileLanSyncBridge,
  mobileDeviceIdentity,
  mobileLanSyncAvailable,
  mobileSyncCredentialGateway,
  onMobileLanInbox,
  onMobileLanPaired,
  onMobileLanPairRequest,
} from './lanSync'

// WebView 的原生 fetch 受 CORS 约束，而用户配置的歌源/歌词源普遍不带
// Access-Control-Allow-Origin，在线搜索会全部失败。注入基于原生 HTTP 的
// fetch 实现（仅原生容器生效），让 @aurora/shared 的请求绕开 WebView 限制
if (Capacitor.isNativePlatform()) {
  setCustomFetch(createNativeFetch())
  // 洛雪宿主依赖（含脚本源码供应器）必须在这里注册一次，不能等到用户点「测试洛雪源」：
  // 聚合搜索会先于它发生，未注册时 searchOnlineTracks 会把 kind='lx' 的源判为
  // 「脚本源码不可得」而静默跳过——用户看到的是「配了源却搜不出歌」且没有任何报错。
  installMobileLxHost()
}

// 单例数据库实例
const db = new MobileDatabase()
// 用 Promise 缓存避免并发 init：MobileDatabase.init 内部虽 initialized 检查，
// 但 createConnection 失败后 initialized 仍为 false，下次会再次尝试 createConnection 报
// "Connection already exists"。用 in-flight Promise 让所有并发 caller 复用同一次 init。
let initPromise: Promise<void> | null = null

async function ensureDbInited() {
  if (!initPromise) {
    initPromise = db.init()
  }
  try {
    await initPromise
  } catch (e) {
    // init 失败时清空缓存，允许后续重试
    initPromise = null
    throw e
  }
}

/** NoopWindowControls：移动端没有原生窗口控制概念（系统级返回/全屏由 OS 托管） */
class NoopWindowControls implements WindowControls {
  async minimize() {}
  async maximize() {}
  async close() {}
  async isMaximized() {
    return false
  }
}

/**
 * 移动端默认下载目录：相对外部存储根（Directory.ExternalStorage）的路径，
 * 与扫描目录共用同一套路径语义（scanner / MobileFolderPicker 都基于该根）。
 * 用户在「设置 → 下载 → 默认下载目录」里选择后即以此为准。
 */
export const DEFAULT_MOBILE_DOWNLOAD_DIR = 'Music/Aurora Music'

/**
 * 「批量替换」时原加密文件的隔离目录（相对外部存储根）。
 *
 * 为什么不是直接删：Android 没有可用的系统回收站通道（见 trashEncryptedSource 的注释），
 * 直接 deleteFile 是一次不可恢复的操作。移进这里等于给用户留了一个「后悔药」，
 * 它在文件管理器里可见、也可以被第三方清理工具当作垃圾扫走。
 */
export const ENCRYPTED_TRASH_DIR = 'Music/Aurora Music/.encrypted-trash'

/**
 * 「删除歌曲」时音频文件的隔离目录（相对外部存储根）。
 *
 * 与 ENCRYPTED_TRASH_DIR 同一套理由：Android 没有可用的系统回收站通道
 * （MediaStore.createTrashRequest 走媒体库会话，Capacitor 这条链上拿不到），
 * 直接 deleteFile 就是不可恢复的删除。移进这里，用户误点一次还能在文件管理器里找回。
 *
 * 目录名以 `.` 开头：scanner 的 walkDir 跳过隐藏目录，因此删掉的歌不会被下次扫描
 * 又扫回曲库（若落在普通目录里，「删除」在重启后就会失效）。
 */
export const TRACK_TRASH_DIR = 'Music/Aurora Music/.trash'

/**
 * 规范化下载目录，得到 Directory.ExternalStorage 下的相对路径。
 * - 空值 → 默认目录
 * - 相对路径（'Music'、'Music/Aurora Music'）→ 去掉尾部斜杠
 * - 绝对路径（'/storage/emulated/0/Music'）→ 用原生侧解析的存储根剥离前缀；
 *   不能硬编码 /storage/emulated/0：多用户/工作资料是 /storage/emulated/10，
 *   外置 SD 卡挂载点又不同，硬编码会把文件写到不存在的位置
 * - 剥离失败 → 回退默认目录，避免落到意料之外的位置
 */
async function normalizeDownloadDir(dir?: string | null): Promise<string> {
  const raw = (dir ?? '').trim()
  if (!raw) return DEFAULT_MOBILE_DOWNLOAD_DIR
  if (!raw.startsWith('/')) return raw.replace(/\/+$/, '') || DEFAULT_MOBILE_DOWNLOAD_DIR
  try {
    const { uri } = await Filesystem.getUri({ path: '', directory: Directory.ExternalStorage })
    const root = uri.replace(/^file:\/\//, '').replace(/\/+$/, '')
    if (root && raw.startsWith(`${root}/`)) {
      return raw.slice(root.length + 1).replace(/\/+$/, '') || DEFAULT_MOBILE_DOWNLOAD_DIR
    }
  } catch (err) {
    console.warn('[Mobile] 解析外部存储根失败，回退默认下载目录:', err)
  }
  return DEFAULT_MOBILE_DOWNLOAD_DIR
}

/** 保留原始错误链：ES2020 目标下 Error 构造器不吃 options.cause，手动挂上 */
function withCause(error: Error, cause: unknown): Error {
  ;(error as Error & { cause?: unknown }).cause = cause
  return error
}

/**
 * 把曲库里的音轨路径规范成「相对外部存储根」的形态（Filesystem 的 ExternalStorage
 * 语义要的就是这个）。
 *
 * 正常路径本来就是相对的（scanner 的 walkDir 产出），这里只为兼容绝对路径的旧记录。
 * 返回 null 表示这个绝对路径不在本应用能操作的外部存储根之内——调用方必须据此
 * 报错而不是跳过该文件，否则会留下「记录已删、文件还在」的假删除。
 */
async function toExternalRelative(filePath: string): Promise<string | null> {
  if (!filePath.startsWith('/')) return filePath
  try {
    const { uri } = await Filesystem.getUri({ path: '', directory: Directory.ExternalStorage })
    const root = uri.replace(/^file:\/\//, '').replace(/\/+$/, '')
    if (root && filePath.startsWith(`${root}/`)) return filePath.slice(root.length + 1)
  } catch (err) {
    console.warn('[Mobile] 解析外部存储根失败:', err)
  }
  return null
}

/**
 * 允许读进内存做封面嵌入的音频上限。
 *
 * 这条链路是**全内存**的：整文件 `arrayBuffer` → `embedCoverIntoAudio` 再产出一份
 * → `uint8ArrayToBase64` 再产出一份 base64 字符串 → Capacitor 桥接把它序列化成 JSON
 * 传给原生，原生再 base64 解码出一份。实测（49.5MB flac，本机跑的就是这份 dist 代码）：
 * JS 侧 RSS 峰值 313MB，base64 是 63.2M 个字符，Java 侧按 UTF-16 再翻倍。
 *
 * 真机现场（HONOR DNP-AN00，2026-11-19 16:47）：App 进程 Java 堆 growth limit 只有
 * 384MB，47MB 的 flac 就崩在这里 ——
 * `OutOfMemoryError: Failed to allocate a 150994952 byte allocation`
 * 栈顶是 `Bridge.callPluginMethod → JSONObject.toString → StringBuilder.append`。
 *
 * 峰值系数约 4.6x，所以安全线定在 8MB。更大的文件跳过嵌入，封面由 UI 的在线封面
 * 兜底（coverUrl → ensureCover），不影响播放，也不影响曲库条目。
 */
const EMBED_COVER_MAX_BYTES = 8 * 1024 * 1024

/**
 * 把封面嵌入刚下载的音频文件（downloadOnlineTrack 的后置步骤）
 * - 读文件用 fetch(convertFileSrc) 流式读，避免 Filesystem.readFile 的 base64 OOM
 * - 封面拉取用 CapacitorHttp（原生 HTTP，不受 WebView CORS 限制）
 * - 文件超过 EMBED_COVER_MAX_BYTES 直接跳过（连读都不读），见该常量的说明
 */
async function embedCoverIntoDownloaded(
  savePath: string,
  track: { title: string; artist?: string; album?: string; coverUrl?: string }
): Promise<void> {
  // 路径前缀不能硬编码 `/storage/emulated/0/`：多用户/工作资料（/storage/emulated/10/）
  // 或外置 SD 卡挂载点不同，硬编码会读到不存在的路径导致封面嵌入静默失败。
  // 统一用 Filesystem.getUri 由原生侧按实际挂载点解析。
  const { uri: abs } = await Filesystem.getUri({ path: savePath, directory: Directory.ExternalStorage })

  // 先按**磁盘大小**判断，超限直接返回：这一步不读文件，避免为一个注定要跳过的
  // 50MB 级 flac 先搬一遍内存（读进来再判断是旧写法的浪费）。
  const sized = await Filesystem.stat({ path: savePath, directory: Directory.ExternalStorage }).catch(
    () => null
  )
  if (sized && typeof sized.size === 'number' && sized.size > EMBED_COVER_MAX_BYTES) {
    console.warn(
      '[Mobile] 文件超过嵌封面上限，跳过（封面走在线兜底）:',
      savePath,
      sized.size
    ) // i18n-exempt: 开发者日志，不进界面
    return
  }

  // 走 shared 的逐段 encode：文件名含中文/空格/`#` 时，裸路径拼进
  // convertFileSrc 生成的 URL 会被 WebView 当成 fragment 截断，fetch 到错误路径
  const fileRes = await fetch(Capacitor.convertFileSrc(encodeFilePathToUrl(abs)))
  if (!fileRes.ok) throw auroraError('runtime.error.downloadFileReadFailed', { status: fileRes.status })
  const fileData = new Uint8Array(await fileRes.arrayBuffer())
  // stat 拿不到大小时的最后一道闸：以实际读到的字节数为准
  if (fileData.length > EMBED_COVER_MAX_BYTES) {
    console.warn('[Mobile] 文件超过嵌封面上限，跳过（封面走在线兜底）:', savePath) // i18n-exempt: 开发者日志，不进界面
    return
  }

  // 容器以**真实字节**为准：落盘扩展名来自源地址推断（推不出来回落 .mp3），
  // 与实际内容不符时按错容器写标签会静默丢封面，甚至破坏音频
  const container = sniffAudioContainer(fileData)
  if (!container) {
    console.warn('[Mobile] 音频容器不在封面嵌入支持范围，跳过:', savePath) // i18n-exempt: 开发者日志，不进界面
    return
  }

  const coverResp = await CapacitorHttp.get({
    url: track.coverUrl!,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    responseType: 'blob',
  })
  if (coverResp.status < 200 || coverResp.status >= 300 || typeof coverResp.data !== 'string') {
    console.warn('[Mobile] 封面下载失败，跳过嵌入:', savePath, coverResp.status) // i18n-exempt: 开发者日志，不进界面
    return
  }
  const coverData = base64ToUint8Array(coverResp.data)
  if (coverData.length < 100) {
    console.warn('[Mobile] 封面内容过小，跳过嵌入:', savePath, coverData.length) // i18n-exempt: 开发者日志，不进界面
    return
  }

  const embedded = embedCoverIntoAudio(
    fileData,
    container,
    { title: track.title, artist: track.artist, album: track.album },
    { data: coverData, mime: detectImageMime(coverData) }
  )
  if (!embedded) {
    console.warn('[Mobile] 嵌入封面失败（容器解析不通过），保留原文件:', savePath) // i18n-exempt: 开发者日志，不进界面
    return
  }
  await Filesystem.writeFile({
    path: savePath,
    directory: Directory.ExternalStorage,
    data: uint8ArrayToBase64(embedded),
  })
}

/**
 * 扫描事件订阅器（替代桌面端 IPC 的 scan:complete/error 事件）
 * 静默后台扫描：无进度事件，App.tsx 通过 onTracksScanned/onScanError 注册回调
 */
type ScanCompleteCb = (tracks: Track[]) => void
type ScanErrorCb = (e: { folder: string; message: string }) => void
type MediaControlCb = (action: string) => void
type TrackScannedCb = (track: Track) => void
type FolderMissingCb = (e: { folder: string; removed: number }) => void
type EncryptedFileCb = (file: EncryptedAudioFile) => void
/** 一次扫描结束时，本轮上报过的加密文件路径全集（供渲染层对账待处理列表） */
type EncryptedScanDoneCb = (payload: { folder: string; paths: string[] }) => void

const scanCompleteCbs = new Set<ScanCompleteCb>()
const scanErrorCbs = new Set<ScanErrorCb>()
const mediaControlCbs = new Set<MediaControlCb>()
const trackScannedCbs = new Set<TrackScannedCb>()
const folderMissingCbs = new Set<FolderMissingCb>()
const encryptedFileCbs = new Set<EncryptedFileCb>()
const encryptedScanDoneCbs = new Set<EncryptedScanDoneCb>()

function emitScanComplete(tracks: Track[]) {
  scanCompleteCbs.forEach((cb) => cb(tracks))
}
function emitScanError(e: { folder: string; message: string }) {
  scanErrorCbs.forEach((cb) => cb(e))
}
function emitTrackScanned(track: Track) {
  trackScannedCbs.forEach((cb) => cb(track))
}
function emitFolderMissing(e: { folder: string; removed: number }) {
  folderMissingCbs.forEach((cb) => cb(e))
}
function emitEncryptedFile(file: EncryptedAudioFile) {
  encryptedFileCbs.forEach((cb) => cb(file))
}
function emitEncryptedScanDone(payload: { folder: string; paths: string[] }) {
  encryptedScanDoneCbs.forEach((cb) => cb(payload))
}

/**
 * 文件夹选择 UI 回调机制：移动端不能用浏览器原生 prompt，
 * 由 UI 层（MobileFolderPicker）调用 setFolderPickerHandler 注册一个打开选择器的回调，
 * pickFolder() 调用该回调并等待用户在 UI 中选完目录后 resolve。
 * 替代旧版 window.prompt 手填路径的方案。
 * options 用于让同一个选择器承载不同用途（扫描目录 / 下载目录）的文案。
 */
type FolderPickerHandler = (options?: FolderPickerOptions) => Promise<string | null>
let folderPickerHandler: FolderPickerHandler | null = null

export function setFolderPickerHandler(handler: FolderPickerHandler | null) {
  folderPickerHandler = handler
}

/** 移动端日志能力实例（懒创建，见 createMobilePlatform 的 logging getter 注释） */
let mobileLogging: MobileLoggingApi | null = null

/** 扫描队列：多个目录串行执行（与桌面端一致），避免并发写数据库 */
let scanChain: Promise<Track[]> = Promise.resolve([])
function enqueueScan(folderPath: string): Promise<Track[]> {
  const task = scanChain.then(() => runScan(folderPath))
  scanChain = task.catch(() => [])
  return task
}

/**
 * 静默期补扫：本轮有加密文件因为「可能还在下载」被跳过时，等静默期过去再扫一次。
 *
 * 移动端比桌面端更需要它：这里**没有目录 watcher**，目录内的新增/改动只有三条路
 * 能被看见——启动、用户手动重扫、或者回到前台（本来连这条都没有）。
 * 刚下完的密文因此会长时间挂在「看不到」的状态，用户以为替换功能丢了文件。
 */
const settleRescan = createSettleRescanScheduler({
  // 补扫直接进同一条扫描队列（enqueueScan 自带串行），不与用户手动触发的扫描打架
  rescan: (folder) => {
    enqueueScan(folder).catch(() => {})
  },
})

async function runScan(folderPath: string): Promise<Track[]> {
  try {
    await ensureDbInited()
    // 校验目录可读
    try {
      await Filesystem.readdir({ path: folderPath, directory: Directory.ExternalStorage })
    } catch {
      // readdir 失败可能是权限不足，也可能是目录已删除：用 stat 区分。
      // 目录确实不存在才清理其曲目；权限问题必须保留记录，避免误删曲库
      const exists = await Filesystem.stat({ path: folderPath, directory: Directory.ExternalStorage })
        .then(() => true)
        .catch(() => false)
      if (!exists) {
        // 目录没了：待补扫也一并取消，否则几秒后还会白跑一次扫描
        settleRescan.cancel(folderPath)
        const removed = await db.deleteTracksByFolder(folderPath)
        console.log('[Mobile] 扫描目录已不存在，清理其曲目:', folderPath, removed)
        const remaining = await db.getAllTracks()
        // 目录没了 → 该目录下的待处理加密文件也不存在了（空集即全部对账掉）
        emitEncryptedScanDone({ folder: folderPath, paths: [] })
        emitScanComplete(remaining)
        emitFolderMissing({ folder: folderPath, removed })
        return remaining
      }
      throw auroraError('runtime.error.scanFolderMissing')
    }
    // 渐进式扫描：每解析完一首立即通知 UI 追加显示
    const encryptedPaths: string[] = []
    let deferred = 0
    await mobileScanFolder(
      folderPath,
      db,
      (track) => {
        emitTrackScanned(track)
      },
      // 加密文件（平台下载的密文）解析必失败、永远进不了曲库：单独上报，
      // 由 UI 提供「用音源重下一份」。旧行为是静默丢弃
      (file) => {
        encryptedPaths.push(file.path)
        emitEncryptedFile(file)
      },
      // 看起来是加密文件但可能还在写：本次不报，等静默期过去补扫一次
      () => {
        deferred += 1
      }
    )
    // 移动端完全没有目录 watcher：不安排补扫的话，刚下完的密文要等用户手动重扫
    // 或重启 App 才会出现在「待处理」里（桌面端至少还有写盘事件能顺手带出来）
    if (deferred > 0) settleRescan.defer(folderPath)
    else settleRescan.markClean(folderPath)
    // 本轮上报的全集交给渲染层对账：列表只增不减的话，用户已删/已转码的密文
    // 会永远留在「待处理」里（见 libraryStore.reconcileEncryptedFiles）
    emitEncryptedScanDone({ folder: folderPath, paths: encryptedPaths })
    // 与桌面端对齐：扫描完成后从数据库读取全库再 emit，
    // 避免多次扫描不同目录时只 emit 本次结果导致前一次曲目被覆盖丢失
    const allTracks = await db.getAllTracks()
    emitScanComplete(allTracks)
    return allTracks
  } catch (err: any) {
    console.error('[Mobile] 扫描失败:', folderPath, err)
    emitScanError({
      folder: folderPath,
      // 事件负载是给人看的结论（不是抛错）：取值在触发时进行，跟随当前界面语言
      message: appTranslate()('runtime.scan.folderUnreadable', { folder: folderPath }),
    })
    throw err
  }
}

/** trackId 仅允许字母数字与连字符，防止路径穿越 */
function isValidTrackId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)
}

/**
 * 删除一张移动端封面缓存文件。
 *
 * coverPath 是 Capacitor.convertFileSrc 之后的地址（形如
 * `https://localhost/_capacitor_file_/data/.../aurora-music/covers/xxx.jpg`），
 * 而 Filesystem API 要的是相对 Directory.Data 的路径，所以要截出 `aurora-music/covers/` 之后的部分。
 * 截不出来（汽水/在线的远端封面地址等）就跳过：那不是本机文件，删不得也删不到。
 * 删除失败一律吞掉——封面没删干净只是占一点磁盘，不该让「已从曲库移除」变成失败。
 */
async function removeMobileCoverFile(coverPath?: string | null): Promise<void> {
  if (!coverPath) return
  const marker = 'aurora-music/covers/'
  const at = coverPath.lastIndexOf(marker)
  if (at < 0) return
  const fileName = coverPath.slice(at + marker.length).split(/[?#]/)[0]
  if (!fileName || fileName.includes('/')) return
  try {
    await Filesystem.deleteFile({ path: `aurora-music/covers/${fileName}`, directory: Directory.Data })
  } catch {
    // 封面不存在或已被清理，忽略
  }
}

export function createMobilePlatform(): PlatformInterface & {
  // 歌单同步与局域网服务端在 Android 上由原生插件 `LanSync` 提供
  // （docs/playlist-sync.md §17）：HTTP 监听、UDP 发现、HMAC 与一键配对都在 Kotlin 侧，
  // 渲染层拿到的仍是同一个 LanSyncBridge。插件没注册时桥为 null，UI 据此隐藏入口。
  supportsPlaylistSync: boolean
  lanSync: LanSyncBridge | null
  /** 对端 PUT 进来的快照（原生事件 → 回调；与桌面端 preload 的下行通道同形状） */
  onLanSyncInbox: (cb: (snapshots: SyncSnapshot[]) => void) => () => void
  /** 对端发来的配对请求（一键配对，§16.6） */
  onLanPairRequest: (cb: (request: LanPairRequest) => void) => () => void
  /** 配对完成（本机作为应答方时由原生侧推） */
  onLanPaired: (cb: (peer: LanPairPeer) => void) => () => void
  /**
   * 同步凭证网关（移动端落到原生 Keystore）。
   *
   * 形状与桌面端 `SyncGateway` 一致，这里手写一份而不再 import 类型：那个接口在
   * `services/platform/index.ts`，而该文件 import 本目录 —— 类型环在 tsc 能过、
   * 在 vite HMR 下偶发 TDZ，不值得为省几行引入。
   */
  sync: {
    device: () => Promise<{ deviceId: string; deviceName: string }>
    saveCredential: (
      configId: string,
      payload: Record<string, string>
    ) => Promise<{ ok: boolean; saved: boolean; encryptionAvailable: boolean }>
    credentialState: (configId: string) => Promise<{ saved: boolean; encryptionAvailable: boolean }>
    clearCredential: (
      configId: string
    ) => Promise<{ ok: boolean; saved: boolean; encryptionAvailable: boolean }>
    getCredential: (configId: string) => Promise<Readonly<Record<string, string>> | null>
  }
  /** WebDAV 的代发出口（原生 HTTP，绕 CORS 并放行 PROPFIND） */
  syncFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  // 扩展接口：扫描事件订阅（移动端用回调替代 IPC 事件）
  onTracksScanned: (cb: (tracks: Track[]) => void) => () => void
  onTrackScanned: (cb: (track: Track) => void) => () => void
  onScanError: (cb: ScanErrorCb) => () => void
  onFolderMissing: (cb: FolderMissingCb) => () => void
  onEncryptedFile: (cb: EncryptedFileCb) => () => void
  /** 一次扫描结束：本轮上报过的加密文件路径全集（渲染层据此对账待处理列表） */
  onEncryptedScanDone: (cb: EncryptedScanDoneCb) => () => void
  onMediaControl: (cb: MediaControlCb) => () => void
  // 音频焦点：Android 没有「互斥」总开关，只有「丢了焦点要不要暂停」这一档，
  // 由原生播放引擎在 onAudioFocusChange 里执行（见 MediaPlaybackService.kt）
  setAudioFocusYieldBehavior: (behavior: AudioFocusYieldBehavior) => Promise<boolean>
  scanFolder: (folderPath: string) => Promise<Track[]>
  // 单文件解析入库：「加密文件 → 按名重下」链路的收尾步骤，
  // 与桌面端 `library:importFile` 同一契约（下载目录未必在扫描目录里）
  importAudioFile: (filePath: string) => Promise<Track | null>
  // 清理原加密文件（批量替换）：移动端没有系统回收站，改成移入隔离目录，
  // 理由与目标目录见 trashEncryptedSource 的实现注释
  trashEncryptedSource: (filePath: string) => Promise<void>
  getAllTracks: () => Promise<Track[]>
  removeFolder: (folderPath: string) => Promise<Track[]>
  // 单曲移除（只删记录 + 封面缓存，不删音频文件）。
  // 这里**不声明 revealTrack**：移动端没有文件管理器桥，能力缺失用「方法不存在」表达
  // （与 LoggingGateway.reveal 同一套约定），UI 据此隐藏「在文件夹中显示」。
  removeTrack: (trackId: string) => Promise<Track[]>
  trashTrack: (trackId: string) => Promise<Track[]>
  // 按需补齐内嵌封面：本机曲目读文件解析、网络存储曲目 Range 读远端，
  // 与桌面端 `covers:ensure` 同一契约（见 localCover.ts / storage.ts）
  ensureCover: (trackId: string, fallback?: Partial<Track>) => Promise<string | null>
  // 在线封面兜底：与桌面端 `covers:fetchOnline` 同一契约（见 localCover.ts）
  fetchOnlineCover: (
    trackId: string,
    options?: OnlineSearchOptions,
    fallback?: Partial<Track>
  ) => Promise<string | null>
  // 在线音乐（推荐歌单 / 榜单）：渲染层直调共享执行器（原生 fetch 不受 CORS 限制）
  musicHall: {
    recommendPlaylists(
      source: MusicHallSource,
      options?: MusicHallOptions
    ): Promise<RecommendPlaylist[]>
    toplistGroups(source: MusicHallSource, options?: MusicHallOptions): Promise<ToplistGroup[]>
    toplistSongs(source: MusicHallSource, options?: MusicHallOptions): Promise<ToplistDetail>
  }
  searchLyrics: (
    query: string,
    artist?: string,
    album?: string,
    duration?: number,
    options?: LyricsSearchOptions
  ) => Promise<LyricsSearchResult | null>
  downloadOnlineTrack: (
    track: { audioUrl: string; title: string; artist?: string; album?: string; coverUrl?: string },
    headers?: Record<string, string>,
    downloadDir?: string
  ) => Promise<{ savedPath: string }>
  /** 媒体库来源（网络存储）：实现在 ./storage.ts，与桌面端同契约、不同形态 */
  syncLibrarySources: (sources: readonly LibrarySourceConfig[]) => Promise<void>
  listStoragePlugins: () => Promise<StoragePluginMeta[]>
  probeLibrarySource: (sourceId: string) => Promise<{ ok: boolean; message: string; sample?: string[] }>
  scanLibrarySource: (sourceId: string) => Promise<{
    tracks: Track[]
    complete: boolean
    failedDirs: number
  }>
  removeLibrarySource: (sourceId: string) => Promise<Track[]>
  saveStorageCredential: (
    sourceId: string,
    payload: Record<string, string>
  ) => Promise<{ ok: boolean } & StorageCredentialState>
  storageCredentialState: (sourceId: string) => Promise<StorageCredentialState>
  clearStorageCredential: (sourceId: string) => Promise<{ ok: boolean } & StorageCredentialState>
  resolveStorageAudio: (track: Pick<Track, 'sourceId' | 'path'>) => Promise<{ src: string | null }>
  /** 媒体缓存（音频 / 封面 / 歌词）：实现在 ./mediaCache.ts，与桌面端同构 */
  resolveCachedAudio: (req: {
    url: string
    key: string
    headers?: Record<string, string>
  }) => Promise<{ src: string | null }>
  resolveCachedCover: (req: {
    url: string
    key: string
    headers?: Record<string, string>
  }) => Promise<{ src: string | null }>
  configureAudioCache: (opts: { limitMB: number }) => Promise<void>
  getAudioCacheUsage: () => Promise<{ usedBytes: number; count: number }>
  clearAudioCache: () => Promise<void>
  /**
   * 诊断日志能力：落盘走应用专属存储 + Capacitor Filesystem。
   * 形状与桌面端网关一致（services/platform/index.ts 的 LoggingGateway），
   * 多出的 flush 供导出前显式冲刷攒批队列。
   */
  logging: MobileLoggingApi
  /**
   * 插件网关（移动端）。
   *
   * 与桌面端形状一致，但**没有 IPC**：注册表在本进程，凭证不支持（无安全存储）。
   * 安装 / 卸载走 Capacitor Filesystem + CapacitorHttp（见 ./pluginInstall.ts）。
   */
  plugins: PluginGateway
} {
  // 凭证网关与局域网桥都必须是**单例**：桥内部持有事件订阅与进行中的配对轮询，
  // 每次访问都新建一个会让「发起配对」与「收到确认」落在两个互不相通的实例上。
  const syncCredentials = mobileSyncCredentialGateway()
  const mobileLan = createMobileLanSyncBridge()

  return {
    platform: 'mobile',

    async pickFolder(options?: FolderPickerOptions): Promise<string | null> {
      // 打开选择器前先确保存储权限：未授权时 readdir 读不到任何目录，
      // 选择器目录树会是空的（用户会误以为手机里没有文件夹）
      const granted = await requestMediaPermissions()
      if (!granted) {
        alert(appTranslate()('runtime.permission.mediaDenied'))
        return null
      }
      // 走 UI 层注册的文件夹选择器（MobileFolderPicker），用户在目录树中点选，
      // 不再使用 window.prompt 手填路径。UI 未注册时降级为 prompt。
      if (folderPickerHandler) {
        try {
          return await folderPickerHandler(options)
        } catch (err) {
          console.warn('[Mobile] pickFolder UI 选择器异常:', err)
          return null
        }
      }
      // 降级路径：UI 未注册时使用旧 prompt 行为
      const hint = appTranslate()('runtime.permission.dirPathHint')
      const input = window.prompt(hint, 'Music')
      if (input === null) return null
      const trimmed = input.trim()
      if (!trimmed) return null
      try {
        await Filesystem.readdir({ path: trimmed, directory: Directory.ExternalStorage })
        return trimmed
      } catch (err) {
        console.warn('[Mobile] pickFolder 目录不可访问:', trimmed, err)
        alert(appTranslate()('runtime.permission.folderUnreachable', { path: trimmed }))
        return null
      }
    },

    async readDir(path: string): Promise<FileInfo[]> {
      try {
        const result = await Filesystem.readdir({
          path,
          directory: Directory.ExternalStorage,
        })
        return result.files.map((e: CapFileInfo) => ({
          name: e.name,
          path: path.endsWith('/') ? `${path}${e.name}` : `${path}/${e.name}`,
          isDirectory: e.type === 'directory',
          size: e.size || 0,
          lastModified: 0,
        }))
      } catch (err) {
        console.warn('[Mobile] readDir 失败:', path, err)
        return []
      }
    },

    async readFile(path: string): Promise<ArrayBuffer> {
      try {
        const result = await Filesystem.readFile({
          path,
          directory: Directory.ExternalStorage,
        })
        const raw = result.data as string
        const b64 = raw.includes(',') ? raw.split(',')[1] : raw
        const binary = atob(b64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        // ArrayBuffer 视图，slice 出独立 buffer（避免 detach 风险）
        return bytes.buffer.slice(0)
      } catch (err) {
        console.warn('[Mobile] readFile 失败:', path, err)
        return new ArrayBuffer(0)
      }
    },

    getAudioSrc(path: string): string {
      // 在线流地址直接返回
      if (/^https?:\/\//i.test(path)) return path
      // Capacitor 文件协议：把 storage 相对路径转成可被 <audio> 加载的 URL
      // 用 Capacitor.convertFileSrc，需要传入 absolute file:// 路径或 capacitor:// scheme
      // Filesystem.getUri 返回 file:// 形式的绝对路径
      // 为避免异步调用，这里用同步的 convertFileSrc + 推断的绝对路径前缀
      const cap = (window as any).Capacitor
      if (cap) {
        // Android 上 native URI 前缀：file:///storage/emulated/0/<path>
        const abs = `/storage/emulated/0/${path.replace(/^\/+/, '')}`
        // 必须逐段 encode 后再交给 convertFileSrc：Capacitor 6 的 convertFileSrc
        // 只是把入参字符串拼进 `http://localhost/_capacitor_file_<path>`（见
        // @capacitor/core 实现），不做任何转义。中文/空格会被 WebView 的 URL
        // 解析器规整，而 `#` 会被当成 fragment 截断，`?` 会被当成 query 截断，
        // 导致 <audio> 请求到错误路径而播放失败。
        // 传入已编码的 file:// URL 是 convertFileSrc 的受支持用法（其实现会识别
        // 并保留该前缀），故此处直接传 encodeFilePathToUrl(abs) 的结果。
        return cap.convertFileSrc(encodeFilePathToUrl(abs))
      }
      return path
    },

    getCoverSrc(path: string): string {
      // scanner 已在扫描时通过 Filesystem.getUri + Capacitor.convertFileSrc
      // 把封面转成可直接在 WebView 加载的 URL 存入 coverPath，
      // 这里原样返回即可。在线 URL（https://）也直接返回。
      return path
    },

    async getMetadata(path: string): Promise<AudioMetadata> {
      // mobile 端：通过 scanner 隐式获取（扫描时已写入数据库），这里直接从数据库查
      await ensureDbInited()
      const track = await db.getTrackById(path)
      if (track) {
        return {
          title: track.title,
          artist: track.artist,
          album: track.album,
          year: track.year,
          genre: track.genre,
          duration: track.duration,
          trackNumber: track.trackNumber,
        }
      }
      // 数据库未命中时，仅返回文件名作为标题
      return {
        title: path.split('/').pop()?.replace(/\.[^.]+$/, '') || 'Unknown',
        artist: 'Unknown',
        album: 'Unknown',
        duration: 0,
      }
    },

    async getUserDataPath(): Promise<string> {
      // 移动端使用 Capacitor Data 目录（应用专属存储）
      try {
        const result = await Filesystem.getUri({ path: '', directory: Directory.Data })
        return result.uri
      } catch {
        return ''
      }
    },

    async saveCover(coverData: Buffer, trackId: string): Promise<string> {
      if (!isValidTrackId(trackId)) return ''
      try {
        const dir = 'aurora-music/covers'
        try {
          await Filesystem.mkdir({ path: dir, directory: Directory.Data, recursive: true })
        } catch (err: any) {
          if (err?.message && !/exist/i.test(err.message)) throw err
        }
        const path = `${dir}/${trackId}.jpg`
        // Buffer 转 base64
        const b64 = coverData.toString('base64')
        await Filesystem.writeFile({
          path,
          directory: Directory.Data,
          data: b64,
          recursive: true,
        })
        return path
      } catch (err) {
        console.warn('[Mobile] saveCover 失败:', err)
        return ''
      }
    },

    async saveLyrics(lyrics: string, trackId: string): Promise<string> {
      if (!isValidTrackId(trackId)) {
        throw new Error('invalid track id')
      }
      return saveLyricsFile(lyrics, trackId)
    },

    async readLyrics(trackId: string): Promise<string | null> {
      if (!isValidTrackId(trackId)) return null
      return readLyricsFile(trackId)
    },

    async searchOnlineTracks(query: string, options?: OnlineSearchOptions): Promise<OnlineTrackSearchResult[]> {
      return searchOnlineTracks(query, options)
    },

    /**
     * 源探测与惰性取址：形态差异收在这一层。
     * - 脚本形态：移动端没有「宿主与调用方分离」的问题，渲染层直接执行共享宿主
     *   （依赖在 ./lxHost.ts 注册，请求走 CapacitorHttp 原生 HTTP）；
     * - 服务形态：直连探测（fetch 已换成原生 HTTP，不受 WebView CORS 限制）。
     */
    async probeSource(input: SourceProbeInput): Promise<SourceProbeResult> {
      if ((input.kind || 'aurora') === 'lx') {
        try {
          const script = input.script?.trim() || (await fetchLxScript(input.sourceUrl))
          const config = {
            id: input.id || 'probe-draft',
            name: input.name || '',
            kind: 'lx' as const,
            sourceUrl: input.sourceUrl,
            headers: input.headers,
            enabled: true,
            script,
          }
          // 优先走 Worker 沙箱（超时可强制终止）；不支持时回落 lxHost 的 new Function 路径
          const sandboxed = await inspectLxSourceInSandbox(config)
          const inspection = sandboxed ?? (await inspectLxSource(config))
          return lxInspectionToProbe(inspection)
        } catch (err) {
          // 底层错误可能是 AuroraError（码 + 参数）：走 renderErrorMessage 渲染成当前语言，
          // 直接读 message 会把编码载荷（AURORA_ERR:{...}）当结论上屏
          return unavailableProbe('lx', renderErrorMessage(err))
        }
      }
      const parsed = parseSourceInput(input.sourceUrl)
      const result = await probeAuroraService(
        parsed?.baseUrl || input.sourceUrl,
        parsed?.apiKey || input.apiKey
      )
      return auroraProbeToResult(result)
    },

    async resolveTrackAudio(track: Track): Promise<Track | null> {
      // 定位凭据：曲目自带的脚本令牌（trackRef）或源内 id（onlineId）。
      // 都没有时这条路不适用：调用方回落按名搜索。
      const ref = track?.trackRef
      const songId = sourceSongIdOf(track?.onlineSource, track?.onlineId)
      if (!ref && !songId) return null

      try {
        const { useLibraryStore } = await import('@/stores/libraryStore')
        const state = useLibraryStore.getState()
        // 脚本多数按音质档位取址，档位唯一意图来源是用户的下载音质设置（默认 flac）
        const quality = state.downloadQuality || 'flac'
        const source = state.onlineSources.find(
          (s) => s.id === (ref?.sourceId || track?.onlineSource)
        )
        if (!source) return null

        // 走**插件门面**（与桌面端同一条路）：不再按 `kind === 'lx'` 分派两套通道。
        // 移动端与插件同进程，直接调共享编排即可（fetch 已被换成 CapacitorHttp，
        // 不受 WebView CORS 限制）。
        //
        // 脚本沙箱的择优（Worker 可打断 vs new Function 回退）仍在 `lxHost` 内部，
        // 对这里透明 —— 那是实现细节，不是调用方的形态判断。
        const resolved = await resolveTrackAudioViaPlugin(
          source,
          track,
          hostContextOf(source),
          quality
        )
        if (!resolved) return null
        return {
          ...track,
          onlineUrl: resolved.url,
          // 插件自报的实际档位：请求 flac 却只拿到 m4a 时，这是「降级提示」的唯一依据
          ...(resolved.quality ? { onlineQuality: resolved.quality } : {}),
          ...(resolved.qualityUrls ? { onlineQualityUrls: resolved.qualityUrls } : {}),
          ...(resolved.coverUrl ? { coverUrl: resolved.coverUrl } : {}),
        }
      } catch (err) {
        // 取址失败要静默回落按名搜索，不打断播放
        console.warn('[音源] 移动端取址失败:', ref?.sourceId || track?.onlineId, err)
        return null
      }
    },

    /**
     * 跨源脚本取址：其它源搜到的曲目交给「认领了该平台」的脚本源现取直链。
     *
     * 与桌面端同一份策略（候选筛选、失败记忆、地址校验都在 shared），差别只在执行：
     * 移动端插件注册表就在本进程，直接调共享编排即可（fetch 已换成 CapacitorHttp，
     * 不受 WebView CORS 限制）。
     */
    async resolveScriptTrackAudio(
      track: Track,
      excludeSourceIds?: string[]
    ): Promise<Track | null> {
      try {
        const { useLibraryStore } = await import('@/stores/libraryStore')
        const state = useLibraryStore.getState()
        const quality = state.downloadQuality || 'flac'
        const excluded = new Set(excludeSourceIds ?? [])
        const hit = await resolveTrackAudioAcrossScriptSources(
          state.onlineSources.filter((s) => !excluded.has(s.id)),
          track,
          (pick) =>
            resolveTrackAudioViaPlugin(
              pick.source,
              { trackRef: pick.ref, onlineSource: pick.source.id },
              hostContextOf(pick.source),
              quality
            ),
          (message) => console.warn('[音源] 跨源取址:', message)
        )
        if (!hit) return null
        return {
          ...track,
          onlineUrl: hit.resolution.url,
          ...(hit.resolution.quality ? { onlineQuality: hit.resolution.quality } : {}),
          ...(hit.resolution.qualityUrls
            ? { onlineQualityUrls: hit.resolution.qualityUrls }
            : {}),
          ...(hit.resolution.coverUrl ? { coverUrl: hit.resolution.coverUrl } : {}),
        }
      } catch (err) {
        console.warn('[音源] 移动端跨源取址失败:', err)
        return null
      }
    },

    /**
     * 在线音乐（推荐歌单 / 榜单）：渲染层直调共享执行器。
     * 移动端 fetch 已被换成 CapacitorHttp（原生 HTTP），不受 WebView CORS 限制，
     * 因此无需像桌面端那样绕主进程
     */
    /**
     * 插件网关（移动端）。
     *
     * 与桌面端的差别：**没有 IPC**。移动端的插件注册表就在本进程（WebView），
     * 所以这里的"网关"其实是直接转发到插件门面与移动端安装器，
     * 而不是跨进程调用。形状与桌面端一致，上层 UI 不需要知道这个差别。
     *
     * 凭证类方法在移动端是空实现：移动端没有 `safeStorage` 等价物，
     * 因此声明了 auth 能力的插件在手机端不可用（`list` 里会如实反映能力，
     * UI 据此隐藏登录面板而不是点了才失败）。
     */
    plugins: {
      async list() {
        const { listCatalogEntries } = await import('./pluginInstall')
        const { entries } = await listCatalogEntries(currentLocale())
        // 只回「音源域且有实际能力」的插件：与桌面端 listPluginMeta 的口径一致
        return entries
          .filter((entry) => entry.domain === 'source' && entry.removable !== undefined)
          .map((entry) => ({
            id: entry.id,
            displayNameKey: entry.displayNameKey || entry.id,
            ...(entry.descriptionKey ? { descriptionKey: entry.descriptionKey } : {}),
            version: entry.version,
            capabilities: entry.capabilities,
            hasCredential: false,
          }))
      },
      // 能力调用：移动端没有 IPC，直接走插件门面（注册表在本进程）
      async probe(pluginId: string, config: unknown) {
        const { getPlugin } = await import('@aurora/shared')
        const plugin = getPlugin(pluginId)
        if (!plugin || typeof plugin.probe !== 'function') {
          return { ok: false, kind: 'aurora', capabilities: [], error: 'AURORA_ERR:{"code":"desktop.error.plugin.capabilityMissing"}' }
        }
        return plugin.probe(config as never, hostContextOf(config as never))
      },
      async search(pluginId: string, config: unknown, query: string, quality?: string) {
        const { getPlugin } = await import('@aurora/shared')
        const plugin = getPlugin(pluginId)
        if (!plugin || typeof plugin.search !== 'function') return []
        return plugin.search(
          config as never,
          query,
          quality as never,
          hostContextOf(config as never)
        )
      },
      async resolveTrack(pluginId: string, config: unknown, ref: unknown, quality?: string) {
        const { getPlugin } = await import('@aurora/shared')
        const plugin = getPlugin(pluginId)
        if (!plugin || typeof plugin.resolveTrack !== 'function') return null
        return plugin.resolveTrack(
          config as never,
          ref as never,
          quality as never,
          hostContextOf(config as never)
        )
      },
      async userPlaylists(pluginId: string, config: unknown) {
        const { getPlugin } = await import('@aurora/shared')
        const plugin = getPlugin(pluginId)
        if (!plugin || typeof plugin.listUserPlaylists !== 'function') return []
        return plugin.listUserPlaylists(config as never, hostContextOf(config as never))
      },
      async playlistTracks(pluginId: string, config: unknown, playlistId: string) {
        const { getPlugin } = await import('@aurora/shared')
        const plugin = getPlugin(pluginId)
        if (!plugin || typeof plugin.getPlaylistTracks !== 'function') return []
        return plugin.getPlaylistTracks(
          config as never,
          playlistId,
          hostContextOf(config as never)
        )
      },
      // 登录类：移动端无安全存储，明确不支持（UI 据 authState.encryptionAvailable 隐藏）
      async login() {
        throw new Error('AURORA_ERR:{"code":"desktop.error.plugin.encryptionUnavailable"}')
      },
      async authState() {
        return { loggedIn: false, encryptionAvailable: false }
      },
      async logout() {
        return { ok: true }
      },
      // ─── 安装 / 卸载 / 目录（移动端：Capacitor Filesystem + 原生 HTTP） ───
      async catalog(locale?: string) {
        const { listCatalogEntries } = await import('./pluginInstall')
        return listCatalogEntries(locale || currentLocale())
      },
      // 启动加载报告：移动端没有 IPC，直接读本进程那次挂载的结果。
      // 与桌面端同一形状，UI 的"插件没加载起来"提示两端共用一套逻辑。
      async startup() {
        const { lastPluginStartupReport } = await import('./pluginInstall')
        return lastPluginStartupReport()
      },
      // 移动端没有"选本地文件"（需要额外原生插件）：明确不给这个方法，
      // UI 据 `pickManifest === undefined` 隐藏对应按钮
      async installFromUrl(url: string, expectedSha256?: string, locale?: string) {
        void expectedSha256
        const { installFromUrl: install } = await import('./pluginInstall')
        return install(url, locale || currentLocale())
      },
      async uninstall(pluginId: string, locale?: string) {
        const { performUninstall } = await import('./pluginInstall')
        return performUninstall(pluginId, locale || currentLocale())
      },
      // 移动端没有"打开所在目录"的文件管理器体验
      async openDir() {
        return { ok: false }
      },
      async removeBroken(dirPath: string) {
        const { removeInstalledPlugin } = await import('./pluginStore')
        // dirPath 形如 `plugins/<id>/manifest.json`：取目录名当插件 id
        const id = dirPath.split('/').filter(Boolean).slice(-2)[0] || ''
        if (!id) return { ok: false, message: 'AURORA_PLUGIN_INVALID_PATH' }
        try {
          await removeInstalledPlugin(id)
          return { ok: true }
        } catch {
          return { ok: false, message: 'AURORA_PLUGIN_REMOVE_FAILED' }
        }
      },
      // ─── 插件启停（与卸载分开：不删磁盘、不碰凭证，内置插件也能停用） ───
      async setPluginEnabled(pluginId: string, enabled: boolean) {
        const { applyPluginEnabled } = await import('./pluginAvailability')
        return applyPluginEnabled(pluginId, enabled)
      },
      async listDisabledPlugins() {
        const { pluginAvailabilitySnapshot } = await import('./pluginAvailability')
        return pluginAvailabilitySnapshot().disabled
      },
    },

    /**
     * 在线发现（推荐 / 榜单）：同样走**插件门面**。
     *
     * 移动端没有独立主进程，插件就在本进程注册（内置插件 + 启动时挂载的已安装插件），
     * 因此这里可以直接调门面 —— 与桌面端主进程走的是同一段代码，
     * 差别只是「谁持有注册表」。改造前这里直连 aurora 协议执行器，
     * 结果是装来的声明式插件在手机端永远不提供在线发现。
     */
    musicHall: {
      async recommendPlaylists(source, options) {
        return recommendViaPlugin(
          source as unknown as OnlineSourceConfig,
          options ?? {},
          hostContextOf(source as unknown as OnlineSourceConfig)
        )
      },
      async toplistGroups(source, options) {
        return toplistsViaPlugin(
          source as unknown as OnlineSourceConfig,
          options ?? {},
          hostContextOf(source as unknown as OnlineSourceConfig)
        )
      },
      async toplistSongs(source, options) {
        return toplistDetailViaPlugin(
          source as unknown as OnlineSourceConfig,
          options ?? {},
          hostContextOf(source as unknown as OnlineSourceConfig)
        )
      },
    },

    /** 在线歌词搜索（与桌面端 lyrics:search 一致，源列表由调用方下传） */
    async searchLyrics(query, artist, album, duration, options) {
      return searchLyrics(query, artist, album, duration, options)
    },

    /**
     * 下载在线歌曲到外部存储的下载目录（默认 Music/Aurora Music/，可在设置里改）
     * - 使用 Capacitor Filesystem.downloadFile（native HTTP 下载，
     *   不受 WebView CORS 限制，也不会像 readFile 那样把大文件转 base64 导致 OOM）
     * - 写入公共目录需要「所有文件访问」权限（Android 11+），未授权时引导用户前往设置
     */
    async downloadOnlineTrack(track, headers, downloadDir) {
      if (!track || typeof track.audioUrl !== 'string' || !/^https?:\/\//i.test(track.audioUrl)) {
        throw auroraError('runtime.error.downloadUrlInvalid')
      }
      // Android 11+ 写公共目录需 MANAGE_EXTERNAL_STORAGE
      const hasAllFiles = await checkAllFilesAccess()
      if (!hasAllFiles) {
        alert(appTranslate()('runtime.permission.allFilesRequired'))
        await openAllFilesAccessSettings()
        throw auroraError('runtime.error.storagePermissionMissing')
      }

      const baseName = sanitizeFileName(
        `${track.artist || appTranslate()('runtime.download.unknownArtist')} - ${track.title || appTranslate()('runtime.download.unknownTitle')}`
      )
      const ext = inferAudioExtFromUrl(track.audioUrl)
      const dir = await normalizeDownloadDir(downloadDir)
      try {
        await Filesystem.mkdir({ path: dir, directory: Directory.ExternalStorage, recursive: true })
      } catch (err: any) {
        // 目录已存在不算错误；其余（无权限、存储卸载）转成结构化错误码，文案由显示端渲染
        if (!err?.message || !/exist/i.test(err.message)) {
          console.error('[Mobile] 创建下载目录失败:', err)
          throw auroraError('runtime.error.downloadDirCreateFailed')
        }
      }

      // 下载前探测同名文件并追加 " (1)" 后缀：downloadFile 对已存在路径会直接覆盖，
      // 静默覆盖用户已下载的歌曲。这里最多探测 99 次，超限回退到时间戳后缀。
      let fileName = `${baseName}${ext}`
      for (let i = 0; i < 100; i++) {
        const candidate = i === 0 ? `${baseName}${ext}` : `${baseName} (${i})${ext}`
        try {
          await Filesystem.stat({ path: `${dir}/${candidate}`, directory: Directory.ExternalStorage })
          // 未抛错说明文件已存在，继续探测下一个后缀
        } catch {
          fileName = candidate
          break
        }
        if (i === 99) {
          fileName = `${baseName} (${Date.now().toString(36)})${ext}`
        }
      }

      const savePath = `${dir}/${fileName}`
      try {
        await Filesystem.downloadFile({
          url: track.audioUrl,
          path: savePath,
          directory: Directory.ExternalStorage,
          headers: headers || {},
        })
      } catch (err) {
        console.error('[Mobile] 下载失败:', err)
        throw auroraError('runtime.error.downloadFailed', undefined, err instanceof Error ? err.message : String(err))
      }

      // 源直链的音频大多不带内嵌封面，下载后用搜索结果里的 coverUrl 嵌入封面
      // （MP3 写 ID3v2 APIC，FLAC 写 PICTURE 块，M4A/MP4 写 ilst covr）。
      // 失败只记日志、保留原文件。
      if (typeof track.coverUrl === 'string' && /^https?:\/\//i.test(track.coverUrl)) {
        try {
          await embedCoverIntoDownloaded(savePath, track)
        } catch (err) {
          console.warn('[Mobile] 封面嵌入失败（不影响下载）:', err)
        }
      } else {
        // 「下载的歌没封面」最常见的就是这一种：源根本没给（或给的不是 http(s)）封面地址。
        // 以前这里完全静默，事后无法区分"没地址"和"下了但没嵌成功"。
        console.warn('[Mobile] 曲目没有可用的封面地址，下载后不嵌封面:', savePath) // i18n-exempt: 开发者日志，不进界面
      }
      // 返回完整路径，便于提示与后续扫描定位。
      // 不能硬编码 `/storage/emulated/0/` 前缀：多用户/工作资料（/storage/emulated/10/）
      // 或外置 SD 卡上真实挂载点不同，硬编码会让「下载完成」提示里的路径打不开。
      // Filesystem.getUri 由原生侧按实际挂载点解析，返回 file:// 形式的绝对 URI，
      // 这里转成本机路径（去掉 file:// 前缀）。
      try {
        const { uri } = await Filesystem.getUri({ path: savePath, directory: Directory.ExternalStorage })
        return { savedPath: uri.replace(/^file:\/\//, '') }
      } catch (err) {
        // getUri 失败时不该让「已下载成功」的结论翻转成失败：退回相对路径，
        // 提示里至少是可读的「下载目录/文件名」
        console.warn('[Mobile] 获取保存路径失败，回退相对路径:', err)
        return { savedPath: savePath }
      }
    },

    // ─── 媒体库来源（网络存储）：实现在 ./storage.ts ───
    // 与桌面端**同契约、不同形态**：桌面端把这套跑在主进程（IPC + 自定义协议代理），
    // 移动端就跑在渲染进程里 —— 插件注册表本来就在这个进程，配置、口令、扫描、
    // 取地址全在这里完成。能力探测（`pluginConfigSurfaces`）看的就是这几个方法。
    async syncLibrarySources(sources: readonly LibrarySourceConfig[]): Promise<void> {
      syncMobileLibrarySources(sources)
    },
    async listStoragePlugins(): Promise<StoragePluginMeta[]> {
      return listMobileStoragePlugins()
    },
    async probeLibrarySource(sourceId: string) {
      return probeMobileLibrarySource(sourceId)
    },
    async scanLibrarySource(sourceId: string) {
      return scanMobileLibrarySource(sourceId, { db, ensureDbInited })
    },
    async removeLibrarySource(sourceId: string): Promise<Track[]> {
      return removeMobileLibrarySource(sourceId, { db, ensureDbInited })
    },
    async saveStorageCredential(
      sourceId: string,
      payload: Record<string, string>
    ): Promise<{ ok: boolean } & StorageCredentialState> {
      return saveStorageCredential(sourceId, payload)
    },
    async storageCredentialState(sourceId: string): Promise<StorageCredentialState> {
      return storageCredentialState(sourceId)
    },
    async clearStorageCredential(
      sourceId: string
    ): Promise<{ ok: boolean } & StorageCredentialState> {
      return clearStorageCredential(sourceId)
    },
    /**
     * 远端媒体库曲目 → 本机可播地址（整首落缓存后再播）。
     * 桌面端不实现：那边用 `aurora-remote://` 协议代理流式播放，不需要落文件。
     */
    async resolveStorageAudio(track: Pick<Track, 'sourceId' | 'path'>) {
      return resolveMobileStorageAudio(track)
    },

    /**
     * 按需补齐内嵌封面（与桌面端 `covers:ensure` 同一契约，`<CoverImage>` 无 coverPath 时调用）。
     *
     * 移动端与桌面端的差别只在**在哪儿执行**：桌面端在主进程解析后写库；
     * 移动端没有第二层进程，所以这里自己读库、自己写库 —— 只更新 store 是不够的，
     * 否则每次冷启动都要为同一首歌再解析一遍同一张封面。
     *
     * 三条分派：
     * - 网络存储曲目（`sourceId`）→ `ensureStorageCoverForTrack`（Range 读远端文件头）；
     * - 本机曲目 → `ensureEmbeddedCoverForTrack`（读本地文件解析内嵌图）。
     *   旧实现这里直接返回 null，理由是"扫描阶段已落盘"—— 但扫描对已入库记录是
     *   原样复用，下载时封面没嵌进去的歌就永久没有封面（见 localCover.ts 顶部说明）；
     * - 曲目尚未入库（扫描窗口期 / 在线快照）→ 用 `fallback` 里的路径兜一次，
     *   没有路径就返回 null，交给 `<CoverImage>` 的在线歌源兜底。
     *
     * 传输层失败一律抛错（故意不吞）：渲染层据此退避重试，而不是把
     * "NAS 暂时不可达 / 文件暂时读不到"记成"这首没有封面"。
     */
    async ensureCover(trackId: string, fallback?: Partial<Track>) {
      if (!isValidTrackId(trackId)) return null
      await ensureDbInited()
      const track = await db.getTrackById(trackId)
      if (track) {
        if (track.sourceId) return ensureStorageCoverForTrack(trackId, { db })
        return ensureEmbeddedCoverForTrack(track, db)
      }
      // 未入库：只有带 path 的**本机**快照才有文件可解析。
      // 网络存储快照（sourceId / remoteUrl，path 是 `webdav:<id>/…` 这类远端坐标）
      // 不能当本机文件读，也不能在这里补封面 —— 交给在线兜底，避免每首歌触发
      // 三次退避重试（8 秒级）去打一个必然失败的读路径。
      if (fallback && (fallback.sourceId || fallback.remoteUrl)) return null
      if (typeof fallback?.path !== 'string' || !fallback.path) return null
      return ensureEmbeddedCoverForTrack(
        {
          id: trackId,
          path: fallback.path,
          title: typeof fallback.title === 'string' ? fallback.title : '',
          artist: typeof fallback.artist === 'string' ? fallback.artist : '',
          album: typeof fallback.album === 'string' ? fallback.album : '',
          duration: typeof fallback.duration === 'number' ? fallback.duration : 0,
          playCount: 0,
          liked: false,
          addedAt: 0,
        } as Track,
        db
      )
    },

    /**
     * 在线封面兜底（与桌面端 `covers:fetchOnline` 同一契约）：内嵌图确认没有时，
     * 按「标题 + 艺术家」搜用户配置的歌源，取版本/时长对得上的候选封面下载缓存。
     *
     * 缺了这条兜底，移动端「我的音乐」里凡是文件不带内嵌封面的曲目（绝大多数是
     * 从在线歌源下载进来的）就永远空图 —— 桌面端有这条链，所以同一个文件那端正常。
     */
    async fetchOnlineCover(trackId: string, options?: OnlineSearchOptions, fallback?: Partial<Track>) {
      if (!isValidTrackId(trackId)) return null
      await ensureDbInited()
      const track = await db.getTrackById(trackId)
      if (track) return ensureOnlineCoverForTrack(track, options, db)
      // 在线曲目不进曲库（最近播放 / 队列只存元数据快照），按 id 查不到：
      // 用渲染层下传的快照兜底，但只取元信息字段，地址类字段一律不信任
      if (!fallback || typeof fallback.title !== 'string' || !fallback.title) return null
      return ensureOnlineCoverForTrack(
        {
          id: trackId,
          path: typeof fallback.path === 'string' ? fallback.path : '',
          title: fallback.title,
          artist: typeof fallback.artist === 'string' ? fallback.artist : '',
          album: typeof fallback.album === 'string' ? fallback.album : '',
          duration: typeof fallback.duration === 'number' ? fallback.duration : 0,
          playCount: 0,
          liked: false,
          addedAt: 0,
        } as Track,
        options,
        db
      )
    },

    // ─── 媒体缓存：音频 / 封面 / 歌词（实现在 ./mediaCache.ts）───
    // 与桌面端同构：三类内容共用一份容量配置、按池 LRU 驱逐，落盘走 Capacitor
    // Filesystem（应用专属目录，无需存储权限）。设置页按能力探测决定是否显示
    // 缓存分区，这里挂上方法即代表移动端可用。
    resolveCachedAudio: resolveMobileCachedAudio,
    resolveCachedCover: resolveMobileCachedCover,
    async configureAudioCache(opts) {
      await configureMobileMediaCache(opts?.limitMB ?? 1024)
    },
    getAudioCacheUsage: getMobileCacheUsage,
    clearAudioCache: clearMobileMediaCache,

    database: db,
    windowControls: new NoopWindowControls(),

    // 扩展接口（仅 mobile 需要）
    async getAllTracks() {
      await ensureDbInited()
      return db.getAllTracks()
    },

    /** 移除扫描目录：删除该目录下的全部曲目，返回移除后的全库列表 */
    async removeFolder(folderPath: string) {
      await ensureDbInited()
      // 待补扫一并取消：几秒后为一个用户已经不关心的目录再扫一遍毫无意义
      settleRescan.cancel(folderPath)
      const removed = await db.deleteTracksByFolder(folderPath)
      if (removed > 0) console.log('[Mobile] 已移除扫描目录并清理曲目:', folderPath, removed)
      return db.getAllTracks()
    },

    /**
     * 从曲库移除单曲：只删数据库记录（封面缓存随记录一起清理），**不删音频文件**。
     * 复用 MobileDatabase.deleteTrack —— 桌面端 deleteTrack 也会清封面，
     * 移动端封面以 trackId 命名，走的是 deleteTrackRows 同一套清理口径。
     */
    async removeTrack(trackId: string) {
      await ensureDbInited()
      if (typeof trackId !== 'string' || !trackId.trim()) return db.getAllTracks()
      const track = await db.getTrackById(trackId)
      if (!track) return db.getAllTracks()
      await db.deleteTrack(trackId)
      // 封面文件与桌面端一样随记录清理：app 私有目录里的孤儿封面不会被任何入口回收
      await removeMobileCoverFile(track.coverPath)
      console.log('[Mobile] 已从曲库移除单曲（音频文件保留）:', trackId)
      return db.getAllTracks()
    },

    /**
     * **删除歌曲**：音频文件移入隔离目录 `.trash/`，成功后再删曲库记录，返回移除后全库。
     *
     * 与 removeTrack 的分界：那个是「不删文件、只是不在曲库里」，这个是用户说
     * 「删除歌曲」时真正想要的结果。桌面端对应实现走 shell.trashItem（系统回收站）。
     *
     * 顺序不能反：先移文件、后删记录。反过来一旦移文件失败，会留下
     * 「曲库里没有、文件还在扫描目录里」的孤儿文件，下次扫描又原样回来。
     * 移文件失败时如实抛出，让 UI 提示失败，而不是假装删掉了。
     *
     * 远端曲目（sourceId 有值）没有本机文件，只清记录。
     */
    async trashTrack(trackId: string) {
      await ensureDbInited()
      if (typeof trackId !== 'string' || !trackId.trim()) return db.getAllTracks()
      const track = await db.getTrackById(trackId)
      if (!track) return db.getAllTracks()

      const filePath = track.path
      if (filePath && !track.sourceId) {
        // 曲库里的 path 一律是相对外部存储根的（scanner 的 walkDir 产出）。
        // 绝对路径只在老数据 / 外部导入时可能出现：剥掉存储根再操作，
        // 剥不掉就如实失败——不能跳过文件只删记录，那等于「删了但文件还在」。
        const relPath = await toExternalRelative(filePath)
        if (!relPath) {
          throw new Error(`unexpected track path: ${filePath}`)
        }
        let exists = true
        try {
          await Filesystem.stat({ path: relPath, directory: Directory.ExternalStorage })
        } catch {
          exists = false
        }
        if (exists) {
          try {
            await Filesystem.mkdir({ path: TRACK_TRASH_DIR, directory: Directory.ExternalStorage, recursive: true })
          } catch (err: any) {
            if (!err?.message || !/exist/i.test(err.message)) {
              console.warn('[Mobile] 创建歌曲隔离目录失败:', err)
              throw withCause(new Error(err instanceof Error ? err.message : String(err)), err)
            }
          }
          // 目标名带时间戳：同一首歌重复删除 / 同名不同目录时不会互相覆盖
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const base = relPath.split('/').pop() || trackId
          try {
            await Filesystem.rename({
              from: relPath,
              to: `${TRACK_TRASH_DIR}/${stamp}__${base}`,
              directory: Directory.ExternalStorage,
              toDirectory: Directory.ExternalStorage,
            })
          } catch (err) {
            console.warn('[Mobile] 移动歌曲文件到隔离目录失败:', filePath, err)
            throw withCause(new Error(err instanceof Error ? err.message : String(err)), err)
          }
        }
      }

      await db.deleteTrack(trackId)
      await removeMobileCoverFile(track.coverPath)
      console.log('[Mobile] 已删除歌曲（音频文件移入隔离目录）:', trackId, filePath)
      return db.getAllTracks()
    },

    // ─── 诊断日志：写应用专属存储（无需权限），导出时才尝试公共目录 ───
    // 懒创建：日志能力在启动最早期就会用到，但 createMobilePlatform 的返回对象是
    // 冻结的单例；用 getter 让「第一次访问时才装配」与「后续访问返回同一实例」同时成立，
    // 实例一旦建好就持有攒批队列，重复创建会把队列清空。
    get logging() {
      if (!mobileLogging) {
        mobileLogging = createMobileLogging(() => ({
          appVersion: APP_VERSION,
          // Capacitor.getPlatform() 而非 process.platform：WebView 里没有 process，
          // 这里要的是 android / ios 而不是宿主 OS
          platform: Capacitor.getPlatform(),
          locale: currentLocale(),
          runtime: `Capacitor ${Capacitor.getPlatform()}`,
          arch: undefined,
        }))
      }
      return mobileLogging
    },

    async scanFolder(folderPath: string) {
      if (typeof folderPath !== 'string' || !folderPath.trim()) {
        emitScanError({ folder: '', message: appTranslate()('runtime.scan.folderUnspecified') })
        throw new Error('empty folder path')
      }
      return enqueueScan(folderPath)
    },

    async importAudioFile(filePath: string) {
      await ensureDbInited()
      return mobileImportAudioFile(filePath, db)
    },

    /**
     * 清理原加密文件（批量替换的替换那一半）。
     *
     * 移动端**没有系统回收站可用**（Android 的 MediaStore.createTrashRequest 走的是
     * 媒体库会话，Capacitor 这条链路上拿不到；直接 deleteFile 就是不可恢复的删除）。
     * 因此改成**移入隔离目录**：`Music/Aurora Music/.encrypted-trash/`。
     * 用户点错一次仍能在文件管理器里找回来，代价只是占一块磁盘；
     * 清理这个目录的入口在设置页的下载目录旁边（与「重下一份」是同一批操作的心智）。
     *
     * 判据与桌面端对齐：只处理**文件名带平台加密标记**的文件。
     * 路径形态是相对 ExternalStorage 的（见 scanner.ts 的 walkDir）。
     */
    async trashEncryptedSource(filePath: string) {
      const base = filePath.split('/').pop() || ''
      if (!isEncryptedAudioName(base)) {
        throw auroraError('runtime.error.notEncryptedAudio')
      }
      const dir = ENCRYPTED_TRASH_DIR
      try {
        await Filesystem.mkdir({ path: dir, directory: Directory.ExternalStorage, recursive: true })
      } catch (err: any) {
        if (!err?.message || !/exist/i.test(err.message)) {
          console.warn('[Mobile] 创建加密文件隔离目录失败:', err)
          throw auroraError('runtime.error.downloadDirCreateFailed')
        }
      }
      // 目标名带时间戳：同一首歌重复重下时不会互相覆盖掉上一次的原件
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      try {
        await Filesystem.rename({
          from: filePath,
          to: `${dir}/${stamp}__${base}`,
          directory: Directory.ExternalStorage,
          toDirectory: Directory.ExternalStorage,
        })
      } catch (err) {
        console.warn('[Mobile] 移动原加密文件失败:', filePath, err)
        throw auroraError('runtime.error.downloadFailed', undefined, err instanceof Error ? err.message : String(err))
      }
    },

    onTracksScanned(cb: ScanCompleteCb) {
      scanCompleteCbs.add(cb)
      return () => scanCompleteCbs.delete(cb)
    },

    onTrackScanned(cb: TrackScannedCb) {
      trackScannedCbs.add(cb)
      return () => trackScannedCbs.delete(cb)
    },

    onScanError(cb: ScanErrorCb) {
      scanErrorCbs.add(cb)
      return () => scanErrorCbs.delete(cb)
    },

    onFolderMissing(cb: FolderMissingCb) {
      folderMissingCbs.add(cb)
      return () => folderMissingCbs.delete(cb)
    },

    onEncryptedFile(cb: EncryptedFileCb) {
      encryptedFileCbs.add(cb)
      return () => encryptedFileCbs.delete(cb)
    },

    onEncryptedScanDone(cb: EncryptedScanDoneCb) {
      encryptedScanDoneCbs.add(cb)
      return () => encryptedScanDoneCbs.delete(cb)
    },

    /**
     * 「其他应用播放声音时」的行为 → 原生播放引擎。
     *
     * Android 的音频焦点由系统统一仲裁：本应用丢焦点时原生侧默认会暂停自己
     * （见 MediaPlaybackService.onAudioFocusChange）。用户选「继续播放」时把策略
     * 下发下去，原生就不再因焦点丢失而暂停本应用。
     * 永远 resolve true：这一档在 Android 上没有「平台不支持」的情形（对比桌面端
     * 需要探测 MPRIS/SMTC 通道），设置页不该为它弹「当前平台不支持」。
     */
    async setAudioFocusYieldBehavior(behavior) {
      nativeSetAudioFocusBehavior(behavior)
      return true
    },

    onMediaControl(cb: MediaControlCb) {
      // 移动端通过 navigator.mediaSession 接收系统媒体键（在 App.tsx 中已注册）
      // 这里保留接口与桌面端 electronAPI.onMediaControl 对齐，但实际无 native 事件
      mediaControlCbs.add(cb)
      return () => mediaControlCbs.delete(cb)
    },

    // 歌单同步：Android 原生插件 `LanSync` 提供完整的局域网服务端（§17）。
    // 插件缺失（Web 端 / 老包 / 单测 node 环境）时桥为 null，入口随之隐藏。
    supportsPlaylistSync: mobileLanSyncAvailable(),
    lanSync: mobileLan,
    onLanSyncInbox: onMobileLanInbox,
    onLanPairRequest: onMobileLanPairRequest,
    onLanPaired: onMobileLanPaired,
    sync: {
      device: mobileDeviceIdentity,
      saveCredential: (configId, payload) => syncCredentials.saveCredential(configId, payload),
      credentialState: (configId) => syncCredentials.credentialState(configId),
      clearCredential: (configId) => syncCredentials.clearCredential(configId),
      getCredential: (configId) => syncCredentials.getCredential(configId),
    },
    // WebDAV 在手机上同样要绕 CORS（WebView 源是 https://localhost），而原生 HTTP
    // 也放行 PROPFIND 这类非标准动词（见 nativeFetch.ts 开头两条路径的说明）。
    ...(Capacitor.isNativePlatform() ? { syncFetch: createNativeFetch() } : {}),
  }
}
