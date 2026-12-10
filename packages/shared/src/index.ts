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
  RecommendPlaylist,
  ToplistPreviewSong,
  ToplistBrief,
  ToplistGroup,
  ToplistSong,
  MusicHallOptions,
  MusicHallSource,
  MusicHallSourceInput,
  OnlineSourceKind,
  SourceTrackRef,
  SourceCapability,
  SourceProbeInput,
  SourceProbeResult,
} from './types'
export {
  LX_KNOWN_PLATFORMS,
  setLxHostDeps,
  getLxHostDeps,
  LX_PLATFORM_LABELS,
  LX_PLATFORM_LABEL_KEYS,
  clearLxSourceCache,
  fetchLxScript,
  setLxScriptFetch,
  inspectLxSource,
  lxQualityFor,
  normalizeLxQuality,
  resolveLxSourceUrl,
  searchLxSource,
} from './lxHost'
export {
  LX_SEARCH_LIMIT,
  setLxScriptProvider,
  getLxScriptProvider,
  resolveLxScript,
  asLxScriptSource,
  toLxMusicInfo,
  isUsableLxMeta,
  resolveLxTrack,
  resolveLxTrackUrl,
  searchLxSourceForAggregate,
} from './lxResolver'
export type {
  LxScriptProvider,
  LxMetaMapping,
  ResolveLxTrackInput,
  LxResolveOutcome,
} from './lxResolver'
export type {
  LxHostDeps,
  LxPlatformCapability,
  LxRequestFn,
  LxRequestOptions,
  LxResponse,
  LxScriptSource,
  LxSearchResult,
  LxSourceInspection,
  LxTrackRef,
} from './lxHost'
export { lxInspectionToProbe, auroraProbeToResult, unavailableProbe } from './sourceProbe'
export {
  searchOnlineTracks,
  searchMusicSource,
  isSearchableSource,
  isSuspiciousAudio,
  correctSuspiciousAudioSources,
  clearSearchCache,
} from './musicSource'
export {
  resolveAuroraTrack,
  resolveAuroraTrackUrl,
  isAuroraTrackSource,
  isTrackEndpointKnownMissing,
  clearTrackEndpointCache,
  sourceSongIdOf,
  TRACK_RESOLVE_TIMEOUT_MS,
} from './trackResolver'
export type {
  AuroraTrackResolve,
  ResolveAuroraTrackInput,
  TrackCapableSource,
} from './trackResolver'
export {
  searchLyrics,
  searchLyricsSource,
  BUILTIN_LYRICS_GET_SOURCE,
  BUILTIN_LYRICS_SOURCE,
} from './lyricsSource'
export {
  fetchRecommendPlaylists,
  fetchToplistGroups,
  fetchToplistSongs,
  musicHallSourceOf,
  musicHallEndpointOf,
} from './musicHall'
export type { ToplistDetail } from './musicHall'
export {
  sanitizeFileName,
  inferAudioExtFromUrl,
  inferAudioTier,
  tierRank,
  isDowngraded,
} from './downloadUtils'
export type { AudioTier } from './downloadUtils'
export {
  encodeFilePathToUrl,
  decodeFileUrlToPath,
  encodePathSegments,
} from './fileUrl'
export { embedCoverIntoAudio, detectImageMime, sniffAudioContainer } from './embedCover'
export type { EmbedMeta, EmbedCover, AudioContainer } from './embedCover'
export { isIncompleteScanRecord, MIN_PLAUSIBLE_TRACK_SECONDS } from './scanRepair'
export {
  detectEncryptedAudioName,
  isEncryptedAudioName,
  isInProgressDownloadName,
  isStillDownloading,
  ENCRYPTED_SETTLE_MS,
  parseEncryptedAudioName,
  encryptedAudioSearchQuery,
} from './encryptedAudio'
export type { EncryptedAudioFile, EncryptedAudioFamily } from './encryptedAudio'
export {
  SETTLE_RESCAN_DELAY_MS,
  SETTLE_RESCAN_MAX_ROUNDS,
  createSettleRescanScheduler,
} from './settleRescan'
export type { SettleRescanDeps, SettleRescanScheduler } from './settleRescan'
export { fetchWithTimeout, setCustomFetch, TimeoutError, isTimeoutError } from './fetchWithTimeout'
export type { FetchLike } from './fetchWithTimeout'
// 音频焦点：其他应用出声时「暂停 / 继续播放」的跨端契约（桌面互斥状态机 + Android 原生引擎共用）
export {
  DEFAULT_AUDIO_FOCUS_YIELD_BEHAVIOR,
  normalizeAudioFocusYieldBehavior,
} from './audioFocus'
export type { AudioFocusYieldBehavior } from './audioFocus'
export {
  normalizeName,
  parsePlaylistText,
  titleScore,
  artistScore,
  scoreOnlineResult,
  isDurationMismatch,
  DURATION_TOLERANCE_SECONDS,
  DURATION_TOLERANCE_RATIO,
  matchTracksByNames,
  matchTracksByPaths,
  storageSourceKey,
  MAX_IMPORT_SONGS,
  TITLE_THRESHOLD,
} from './importMatch'
export {
  extractShareUrl,
  resolvePlaylistUrl,
  parsePlaylistLink,
} from './playlistResolver'
export {
  tradToSimp,
  normalizeForMatch,
  firstArtistOf,
  hasKnownArtist,
  hasVersionMarker,
  hasVersionMarkerStrict,
  targetHasVersionMarker,
  isNonOriginalCandidate,
  cleanTitleForQuery,
  titleVariants,
  titleMatches,
  artistMatches,
  pickCoverCandidate,
  borrowCoverFromBatch,
  fillMissingCoversFromBatch,
  PLACEHOLDER_ARTISTS,
} from './coverMatch'
export type { CoverMatchTarget } from './coverMatch'
export type { PlaylistCapableSource, ResolvePlaylistOptions } from './playlistResolver'
export { mergeLegacyPlaylistSources, migrateOnlineSources } from './sourceMigration'
export {
  AURORA_ENDPOINT_FALLBACK,
  normalizeSourceBase,
  apiKeyFromUrl,
  parseSourceInput,
  checkSourceForm,
  searchEndpointOf,
  trackEndpointOf,
  playlistEndpointOf,
  lyricEndpointOf,
  hallEndpointOf,
  fillEndpointTemplate,
  buildAuroraEndpoints,
  parseAuroraEndpoints,
  parseAuroraCapabilities,
  probeAuroraService,
} from './auroraPreset'
export type {
  AuroraEndpoints,
  AuroraSourceKind,
  ParsedSourceInput,
  AuroraFormCheck,
  SourceEndpointInput,
  AuroraProbeResult,
} from './auroraPreset'
export type { TrackIdentityFields, DuplicateGroup } from './trackIdentity'
export {
  DURATION_MATCH_TOLERANCE,
  isLocalCopy,
  preferTrackCopy,
  dedupeTracksForDisplay,
} from './trackIdentity'
export type { MediaProvider } from './mediaProvider'
export {
  webdavMediaProvider,
  getMediaProvider,
  registerMediaProvider,
  registeredMediaProviderKinds,
  mediaProviderOf,
} from './mediaProvider'
export {
  CACHE_POOLS,
  CACHE_INDEX_VERSION,
  CACHE_FETCH_UA,
  CACHE_TOUCH_FLUSH_MS,
  POOL_RATIO,
  POOL_MIN_MB,
  poolLimitsMB,
  cacheBodyKey,
  cacheFileKey,
  sumSizes,
  selectEvictions,
  parseCacheIndex,
  serializeCacheIndex,
  audioExtFrom,
  imageExtFrom,
  hashCacheKey,
} from './mediaCacheCore'
export type { CachePool, CacheEntry } from './mediaCacheCore'
export type { LibrarySourceConfig, RemoteEntry, WalkOptions, ParsedAudioFormat } from './webdav'
export {
  REMOTE_SCHEME,
  WebdavError,
  METADATA_HEAD_BYTES,
  normalizeHeadParsedDuration,
  AUDIO_EXTENSIONS,
  isAudioFileName,
  shouldSkipDir,
  guessAudioMime,
  normalizeBaseUrl,
  joinUrl,
  buildAuthHeader,
  webdavHeaders,
  resolveRemoteUrl,
  buildRemoteAudioUrl,
  isRemoteAudioUrl,
  parseRemoteAudioUrl,
  storagePathFor,
  storagePathPrefix,
  parseMultiStatus,
  listWebdavDir,
  walkWebdavAudio,
  testWebdavConnection,
  openWebdavRange,
  openWebdavStream,
  // 歌单同步用的纯文本原语 + 传输注入点（主进程注入 IPC 代理的 fetch，绕开 CORS）
  readWebdavText,
  writeWebdavText,
  ensureWebdavDir,
  setWebdavFetch,
} from './webdav'
export { firstSuccess, mapWithConcurrency } from './concurrency'
export type { FirstSuccessOptions, FirstSuccessHit } from './concurrency'
export * from './i18n'
export * from './logging'

// ─── 插件层（音源形态的注册表与契约） ─────────────────────────────
// 上层按「能力是否存在」调用插件，不做 kind 判断。见 docs/plugins.md
export {
  registerPlugin,
  unregisterPlugin,
  getPlugin,
  listPlugins,
  hasCapability,
  clearPluginsForTest,
  auroraPlugin,
  lxPlugin,
  qishuiPlugin,
  qishuiCoverUrl,
  extractSessionId,
  AURORA_PLUGIN_CAPABILITIES,
  LX_PLUGIN_CAPABILITIES,
  builtinPlugins,
  ensureBuiltinsRegistered,
  resetBuiltinsRegistrationForTest,
  // 加载健康登记：插件出错只记账、不打断启动，UI 据此提示用户
  clearPluginFailuresForTest,
  isolatePluginStep,
  notePluginFailure,
  pluginFailures,
  pluginStartupReport,
  pluginIdOf,
  pluginFieldsOf,
  // 插件启停（用户级开关）：纯内存态，落盘由两端平台层负责
  clearPluginAvailabilityForTest,
  disabledPluginIds,
  isPluginEnabled,
  parseDisabledPluginIds,
  serializeDisabledPluginIds,
  setDisabledPluginIds,
  setPluginEnabled,
  PLUGIN_AVAILABILITY_FILE_VERSION,
  // 能力判定（取代各处 `kind === 'xxx'` 分支）
  pluginForSource,
  canSearchSource,
  canParsePlaylist,
  canResolveTrack,
  sourceHasLyrics,
  lyricsSourceViaPlugin,
  needsAuth,
  sourceCacheKeyOf,
  // 在线发现（推荐歌单 / 榜单）：与搜索 / 取址同属插件能力
  canBrowseHall,
  recommendViaPlugin,
  toplistsViaPlugin,
  toplistDetailViaPlugin,
  hostContextOf,
  // 单曲取址的统一编排（跨端共用）
  resolveTrackAudioViaPlugin,
  trackRefFor,
  // 跨源脚本取址：脚本源按平台认领，别的源搜到的曲目先问它要直链（失败静默回落）
  scriptSourcesForTrack,
  hasScriptSourceCandidate,
  resolveTrackAudioAcrossScriptSources,
  clearScriptSourceMemo,
  inferPlatformFromUrl,
  // 宿主能力注册表：插件「需要宿主给什么」的登记与判定（与 health 的「坏没坏」是两件事）
  HOST_CAPABILITY_VERSION,
  clearHostCapabilitiesForTest,
  describeMissingCapabilities,
  getHostCapability,
  listHostCapabilities,
  registerHostCapability,
  requirementsOfManifest,
  resolveRequirements,
  unregisterHostCapability,
  degradedBuiltins,
} from './plugin'
export type {
  SourcePlugin,
  PluginCapability,
  PluginContext,
  PluginCredential,
  PluginAuthState,
  PluginPlaylist,
  ResolvedAudio,
  PluginFailure,
  PluginFailureStage,
  PluginStartupReport,
  // 依赖声明的形状（`SourcePlugin.requires` 用的是它）
  CapabilityGap,
  CapabilityRequirement,
  HostCapability,
  HostCapabilityId,
  ManifestDependencyInput,
  PluginAvailability,
  // 跨源脚本取址的候选形状（执行回调由两端各自注入）
  ScriptSourcePick,
  ScriptSourcePickInput,
  ScriptSourceResolution,
} from './plugin'

// ─── 存储插件层（曲库来源形态的注册表与契约） ─────────────────────
// 上层按「能力是否存在」调用存储插件，不做 kind 判断；配置里用 pluginId。
export {
  BUILTIN_STORAGE_PLUGINS,
  DEFAULT_STORAGE_PLUGIN_ID,
  WEBDAV_STORAGE_FIELDS,
  clearStoragePluginsForTest,
  getStoragePlugin,
  isStorageTransportError,
  librarySourcePluginId,
  listStoragePluginMeta,
  listStoragePlugins,
  markTransportError,
  registerStoragePlugin,
  registeredStoragePluginIds,
  storageCapabilitiesOf,
  storagePluginAvailable,
  storageErrorStatus,
  storageFieldValue,
  storagePluginOf,
  storageStringField,
  webdavStoragePlugin,
  // SFTP / SMB：依赖只装在桌面端，故为注入式
  SFTP_STORAGE_FIELDS,
  SMB_STORAGE_FIELDS,
  sftpStoragePlugin,
  smbStoragePlugin,
  setSsh2Module,
  setSmb2Module,
  ssh2Available,
  smb2Available,
  parseRangeHeader,
  parseSmbRangeHeader,
  sftpRemotePathOf,
  smbPathOf,
} from './plugin/storage'
export type {
  StorageFieldDef,
  StorageFieldKind,
  StoragePlugin,
  StoragePluginCapability,
  StoragePluginMeta,
  StorageProbeResult,
} from './plugin/storage'

// ─── 声明式插件层（A 档：从 URL / 本地文件安装，不执行任何第三方代码） ───
// 清单格式、校验、清单→实现的构造、跨域目录投影、主机白名单 fetch。
// 设计边界见 docs/plugins.md「从 URL / GitHub 导入插件」。
export {
  PLUGIN_ID_PATTERN,
  PLUGIN_MANIFEST_FORMAT,
  SUPPORTED_MANIFEST_FORMATS,
  buildLyricsRunner,
  buildPluginCatalog,
  buildSourcePlugin,
  catalogByDomain,
  createGuardedFetch,
  declaredLocalesOf,
  entryHasCapability,
  entryUsableAsSource,
  fillLyricsUrl,
  hostAllowed,
  hostNotAllowedError,
  hostOf,
  isHostNotAllowedError,
  lyricsConfigOf,
  manifestDescription,
  manifestDisplayName,
  parsePath,
  readAtPath,
  readBoolean,
  readNumber,
  readString,
  resolveLocalized,
  supportedFormatsLabel,
  validatePluginManifest,
  valueAtPath,
} from './plugin/manifest'
export type {
  DeclarativeLyricsHit,
  DeclarativeLyricsSpec,
  DeclarativeResolveEndpoint,
  DeclarativeResolveFieldMap,
  DeclarativeSearchEndpoint,
  DeclarativeSourceSpec,
  DeclarativeTrackFieldMap,
  InstalledPlugin,
  InstalledPluginScan,
  LocalizedText,
  ManifestIssue,
  ManifestValidation,
  PathSegment,
  PluginCatalogEntry,
  PluginDomain,
  PluginInstallRecord,
  PluginInstallRequest,
  PluginInstallResult,
  PluginManifest,
  PluginPermission,
  PluginProvenance,
} from './plugin/manifest'
export type { PluginAvailabilityFile, PluginAvailabilitySnapshot } from './plugin/availability'

// 已安装插件的运行期登记（注册 / 撤销 / 启动时挂载）
export {
  canInstall,
  clearInstalledForTest,
  guardedFetchOf,
  installManifestIntoRuntime,
  installedManifests,
  isInstalledPlugin,
  mountInstalled,
  pluginRegistered,
  registerInstalledPlugin,
  removeManifestFromRuntime,
  scriptBodyFor,
  unregisterInstalledPlugin,
} from './plugin/installed'

// 歌单同步插件层（注册表 / 快照 / 曲目引用 / 合并 / 内置插件）。
// 用 `export *`：这一层的每个导出都是新 API（双端 + 插件面板都要），
// 逐条枚举只会漏（漏一个就是 T3 侧「模块没有导出成员」的编译错误）。
// 名字与上方各层无重叠，`export *` 不会遮蔽既有同名导出。
export * from './plugin/sync'
