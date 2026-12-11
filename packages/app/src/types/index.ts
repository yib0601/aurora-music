// 歌源协议规范（音乐源 / 歌词源）与执行器统一由 @aurora/shared 提供，双端共用
import type {
  OnlineSourceConfig,
  OnlineSearchOptions,
  OnlineTrackSearchResult,
  DownloadQuality,
  LyricsSourceConfig,
  LyricsSearchOptions,
  LyricsSearchResult,
  PlaylistResolverConfig,
  ParsedSong,
  PlaylistParseResult,
  LibrarySourceConfig,
  RemoteEntry,
  RecommendPlaylist,
  ToplistPreviewSong,
  ToplistBrief,
  ToplistGroup,
  ToplistSong,
  MusicHallOptions,
  MusicHallSource,
  ToplistDetail,
  OnlineSourceKind,
  SourceTrackRef,
  SourceProbeInput,
  SourceProbeResult,
  LxSourceInspection,
  LxScriptSource,
  // 存储插件：可添加的协议元信息（纯数据，可经 IPC）+ 声明式字段
  StoragePluginMeta,
  StorageFieldDef,
  StorageFieldKind,
  StoragePluginCapability,
  EncryptedAudioFile,
  EncryptedAudioFamily,
  // 诊断日志契约：形状由 shared 的 logging/ipcContract 定义，preload 与渲染层共用同一份，
  // app 内（平台层 / 服务层 / 设置页）从这里取即可，不必各自 import @aurora/shared
  LoggingRendererApi,
  LogStorageInfo,
  LogBundleResult,
  LogExportResult,
  LogFileInfo,
} from '@aurora/shared'

export type {
  OnlineSourceConfig,
  OnlineSearchOptions,
  OnlineTrackSearchResult,
  DownloadQuality,
  LyricsSourceConfig,
  LyricsSearchOptions,
  LyricsSearchResult,
  PlaylistResolverConfig,
  ParsedSong,
  PlaylistParseResult,
  LibrarySourceConfig,
  RemoteEntry,
  RecommendPlaylist,
  ToplistPreviewSong,
  ToplistBrief,
  ToplistGroup,
  ToplistSong,
  MusicHallOptions,
  MusicHallSource,
  ToplistDetail,
  OnlineSourceKind,
  SourceTrackRef,
  SourceProbeInput,
  SourceProbeResult,
  LxSourceInspection,
  LxScriptSource,
  // 诊断日志契约（同上方 import 的说明）：从 app 内部统一经 @/types 取，避免多处直连 shared
  LoggingRendererApi,
  LogStorageInfo,
  LogBundleResult,
  LogExportResult,
  LogFileInfo,
  // 存储插件：可添加的协议元信息（纯数据，可经 IPC）+ 声明式字段
  StoragePluginMeta,
  StorageFieldDef,
  StorageFieldKind,
  StoragePluginCapability,
  // 加密音频识别结果（扫描时由平台层上报，见 services/platform 的 onEncryptedAudioFound）
  EncryptedAudioFile,
  EncryptedAudioFamily,
}

export interface Track {
  id: string
  /**
   * 存储坐标：
   * - 本机来源：绝对文件路径
   * - WebDAV 来源：`webdav:<sourceId>/<相对路径>`（来源编进 path，天然按来源隔离）
   */
  path: string
  /** 所属媒体库来源 id（undefined = 本机目录） */
  sourceId?: string
  /**
   * 远端曲目播放地址（aurora-remote://<sourceId>/<相对路径>）。
   * 由主进程注册的自定义协议代理到 WebDAV 并附带鉴权，因此地址里不含口令，
   * 也不会过期——这一点与在线歌源的 onlineUrl 有本质区别，持久化时不可剥离。
   */
  remoteUrl?: string
  title: string
  artist: string
  album: string
  year?: number
  genre?: string
  duration: number
  trackNumber?: number
  coverPath?: string
  fileSize?: number
  addedAt: number
  lastPlayedAt?: number
  playCount: number
  liked: boolean
  // 在线歌曲扩展字段（本地歌曲为 undefined）
  onlineUrl?: string
  /** 在线封面地址（源提供时才有），下载时随文件嵌入 */
  coverUrl?: string
  /** 多音质地址（源提供时才有；键为音质档位 128 / 320 / flac），下载时按音质设置挑选 */
  onlineQualityUrls?: Partial<Record<DownloadQuality, string>>
  /**
   * 这条音频的**实际档位**原始声明（源提供的 quality 原样保存，可能是 "320" /
   * "flac" / "flac24bit" / 空，兜底源还会给认不出的值）。
   *
   * 为什么要存：源经常在请求 flac 时给出 C400 的 m4a（有损），却把多音质地址留空或
   * 只给低档 —— 光看 `onlineUrl` 的扩展名只能说「有损」，说不出档位，降级提示就无从
   * 判断。这里只原样携带，归一与比较统一交给 shared 的 `inferAudioTier`。
   *
   * 生命周期与 `onlineUrl` 一致（它是这次取址的属性，直链过期后不再成立），
   * 持久化时一起剥离（见 playerStore.stripOnlineUrl / libraryStore.addRecentPlayed）。
   */
  onlineQuality?: string
  /** 来源标识（源配置的 id） */
  onlineSource?: string
  /** 来源展示名（源配置的 name） */
  onlineSourceName?: string
  /** 音频实际来源后端标识（源提供 qualitySource 字段时才有），行内展示 */
  onlineAudioSource?: string
  onlineId?: string
  /**
   * 源私有的曲目定位令牌（惰性取址的源才有）：这类源在搜索阶段只给得出元信息，
   * 播放地址由取址门面（platform.resolveTrackAudio）按这份令牌向源现取。
   * 应用只携带、不解释；持久化时与 onlineUrl 一起剥离（令牌依赖上游、直链会过期，
   * 重启后按元信息重新搜索即可）。
   */
  trackRef?: SourceTrackRef
}

export interface Album {
  id: string
  name: string
  artist: string
  coverPath?: string
  year?: number
  trackCount: number
}

export interface Playlist {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  trackIds: string[]
}

/** 逐字（卡拉OK）时间轴里的一个词元：time 是该词开始被唱到的时刻 */
export interface LyricWord {
  time: number
  text: string
}

export interface LyricLine {
  time: number
  text: string
  /**
   * 逐字时间轴。只有**增强 LRC**（`<mm:ss.xxx>` 尖括号标签）才带它；
   * 普通 LRC 为 undefined，此时渲染层按整行做线性填充。
   *
   * 词元 text 里保留原有的空格与标点（不做分词），渲染时原样拼回去即可还原整行。
   */
  words?: LyricWord[]
  /**
   * 与原文同一时间戳的译文（双语 LRC）。
   *
   * 由 parseLRC 从「同时间戳紧邻的第二条」折叠而来，渲染层作为副行小字显示：
   * 不参与逐字填充（译文没有自己的逐字轴），也不参与行数/滚动定位。
   */
  trans?: string
  /**
   * 该行结束时刻（= 下一行的时间）。由 parseLRC 排序后统一回填，
   * 用于「整行线性填充」与滚动/高亮的时长估算；最后一行恒为 undefined。
   */
  endTime?: number
}

export interface FileInfo {
  name: string
  path: string
  isDirectory: boolean
  size: number
  lastModified: number
}

export interface AudioMetadata {
  title: string
  artist: string
  album: string
  year?: number
  genre?: string
  duration: number
  trackNumber?: number
  cover?: {
    data: Buffer
    format: string
  }
}

export type RepeatMode = 'off' | 'all' | 'one'

export type ShuffleMode = 'off' | 'on'

export type ViewMode = 'list' | 'grid'

/** 曲库浏览标签：全部歌曲 / 按专辑 / 按艺术家 */
export type LibraryTab = 'songs' | 'albums' | 'artists'

/** 曲库排序字段；default 为数据库默认顺序（艺术家 → 专辑 → 曲号 → 标题） */
export type SortField = 'default' | 'title' | 'artist' | 'album' | 'duration' | 'addedAt'

export type SortOrder = 'asc' | 'desc'

export interface SearchResult {
  title: string
  artist: string
  album: string
  duration?: number
  lyrics?: LyricLine[]
}

export interface DatabaseAdapter {
  init(): Promise<void>
  insertTrack(track: Track): Promise<void>
  getAllTracks(): Promise<Track[]>
  getTrackById(id: string): Promise<Track | null>
  getTracksByAlbum(album: string, artist: string): Promise<Track[]>
  searchTracks(query: string): Promise<Track[]>
  updateTrack(id: string, updates: Partial<Track>): Promise<void>
  deleteTrack(id: string): Promise<void>
  insertAlbum(album: Album): Promise<void>
  getAllAlbums(): Promise<Album[]>
  getAlbumById(id: string): Promise<Album | null>
  insertPlaylist(playlist: Playlist): Promise<void>
  getAllPlaylists(): Promise<Playlist[]>
  getPlaylistById(id: string): Promise<Playlist | null>
  updatePlaylist(id: string, updates: Partial<Playlist>): Promise<void>
  deletePlaylist(id: string): Promise<void>
  getLikedTracks(): Promise<Track[]>
  getRecentlyPlayed(limit?: number): Promise<Track[]>
  getMostPlayed(limit?: number): Promise<Track[]>
}

export interface WindowControls {
  minimize(): Promise<void>
  maximize(): Promise<void>
  close(): Promise<void>
  isMaximized(): Promise<boolean>
}

/**
 * 目录选择器的展示文案：同一个选择器被「扫描目录」「下载目录」复用，
 * 由调用方指定标题与说明，避免出现「选下载目录」却写着「选择扫描目录」的错位。
 * 桌面端走系统原生对话框，忽略该参数。
 */
export interface FolderPickerOptions {
  title?: string
  description?: string
  confirmLabel?: string
}

export interface PlatformInterface {
  platform: 'desktop' | 'mobile'
  pickFolder(options?: FolderPickerOptions): Promise<string | null>
  readDir(path: string): Promise<FileInfo[]>
  readFile(path: string): Promise<ArrayBuffer>
  getAudioSrc(path: string): string
  getCoverSrc(path: string): string
  getMetadata(path: string): Promise<AudioMetadata>
  getUserDataPath(): Promise<string>
  saveCover(coverData: Buffer, trackId: string): Promise<string>
  saveLyrics(lyrics: string, trackId: string): Promise<string>
  readLyrics(trackId: string): Promise<string | null>
  searchOnlineTracks(query: string, options?: OnlineSearchOptions): Promise<OnlineTrackSearchResult[]>
  /**
   * 源探测（设置页「测试」与保存前校验）：拉取、执行、鉴权这些形态差异全部由平台适配器
   * 吸收，返回形态无关的能力结论 —— UI 不需要知道源是服务形态还是脚本形态。
   * 桌面端经主进程执行（避开渲染进程 CORS），移动端走原生 HTTP，浏览器端返回不可用结论。
   */
  probeSource(input: SourceProbeInput): Promise<SourceProbeResult>
  /**
   * 惰性取址：曲目带 trackRef（源只给元信息）时向源索取可播放地址并回填副本（onlineUrl）；
   * 无定位令牌、源不可用或取址失败一律返回 null（调用方回落既有搜索取址路径）。
   * 只读：不写库、不落盘。
   */
  resolveTrackAudio(track: Track): Promise<Track | null>
  /**
   * 跨源脚本取址（可选能力）：脚本源声明了自己认领的平台（`OnlineSourceConfig.platform`）时，
   * 把**别的源**搜到的同平台曲目交给它按源内 id 现取直链，回填副本的 `onlineUrl`。
   *
   * 为什么需要它：洛雪自定义脚本大多只实现 `musicUrl`、不实现 `search`，所以「搜歌」仍由
   * 常规音源服务负责，脚本只在播放/下载时提供更优（或唯一可用）的直链。
   * 失败一律返回 null 且不抛错，调用方回落曲目原有地址 —— 缺这条能力的环境（web / 未知环境）
   * 不实现该方法即可，调用方据「方法是否存在」跳过。
   *
   * @param excludeSourceIds 换源重取时跳过这些源（播放失败的源不该被再次选中）
   */
  resolveScriptTrackAudio?(track: Track, excludeSourceIds?: string[]): Promise<Track | null>
  database: DatabaseAdapter
  windowControls: WindowControls
}

/**
 * 在线音乐读取能力（可选）：三端实现见 services/platform/*
 * - 桌面端：转发到主进程执行（渲染进程 fetch 会被上游 CORS 拦截）
 * - 移动端：渲染层直调 shared（fetch 已换成 CapacitorHttp）
 * - Web 端：空实现（浏览器无该能力），在线音乐据此展示不可用空态
 */
export interface MusicHallPlatform {
  recommendPlaylists(options?: MusicHallOptions): Promise<RecommendPlaylist[]>
  toplistGroups(options?: MusicHallOptions): Promise<ToplistGroup[]>
  toplistSongs(options?: MusicHallOptions): Promise<ToplistDetail>
}

/**
 * 存储来源的口令状态。
 *
 * **只描述状态、不含内容**：口令原文永远留在主进程（`safeStorage` 加密落盘），
 * 渲染层只能知道「有没有存」以及「这台机器能不能安全地存」。
 *
 * 形状定义在这里而不是从 `@aurora/shared` 取：主进程与渲染层是两个编译单元，
 * 主进程的自有类型（`desktop/src/ipc/storageCredentials.ts`）不该被渲染层直接 import
 * （会拖进 `electron` 依赖）。两边靠 IPC 契约对齐，由本接口描述渲染层看到的那一半。
 */
export interface StorageCredentialState {
  /** 是否已保存口令 */
  saved: boolean
  /**
   * 本机是否具备加密能力。为 false 时（少数无 keyring 的 Linux 桌面）
   * 主进程会**拒绝**写明文，UI 应提示「本机无法安全保存口令」而不是让用户反复重试。
   */
  encryptionAvailable: boolean
  /**
   * 口令落在哪儿（可选：老对话通道没有这个字段，按 `'keystore'` 理解）。
   *
   * 存在的理由：移动端没有 keyring，只能写进应用私有目录（Android 上受应用沙箱保护，
   * 但没有额外加密）。这件事**必须能被 UI 如实说出来** —— 用 `encryptionAvailable:false`
   * 表达会走进"每次启动都要重新输入"的文案，而那边其实已经存住了。
   */
  protection?: 'keystore' | 'app-private'
}
