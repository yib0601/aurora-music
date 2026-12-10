import { useEffect, useMemo, useState, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import {
  Play, Pause, Heart, Plus, ListEnd, ListMusic, Music2, ArrowLeft,
  BarChart3, Clock, Calendar, Tag, HardDrive, Layers, History, MoreHorizontal,
  Radio, Folder, Cloud, ChevronDown, Download, Loader2, FolderOpen, Trash2, type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LyricsView } from '@/components/lyrics/LyricsView'
import { cn, formatTime } from '@/lib/utils'
import { useLocale, useT } from '@/i18n'
import {
  formatBytes,
  formatDate,
  storagePathPrefix,
  type AppTranslator,
  type MessageKey,
} from '@aurora/shared'
import { useLibraryStore } from '@/stores/libraryStore'
import type { LibrarySourceConfig } from '@/types'
import { usePlayerStore } from '@/stores/playerStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useDisplayTracks } from '@/hooks/useDisplayTracks'
import { loadLyricsForTrack } from '@/services/lyrics.service'
import { useDownloadOnlineTrack } from '@/hooks/useDownloadOnlineTrack'
import { isDownloadableOnlineTrack } from '@/lib/onlineTrack'
import { useGoBack, useOpenSongDetail } from '@/lib/navigation'
// 歌曲详情页没有独立页头：本页唯一的 h1 是黑胶旁的歌名，故用一级页头档
import { PageTitle, EmptyText, EmptyTitle, GroupLabel } from '@/components/PageHeading'
import { CoverImage } from '@/components/common/CoverImage'
import {
  canRevealInFolder,
  canDeleteTrackFile,
  requestDeleteTrack,
  requestRemoveTrackFromLibrary,
  revealTrackInFolder,
} from '@/components/common/TrackLibraryActions'
import { PlaybackExtrasMenu } from '@/components/player/PlaybackExtrasMenu'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Track } from '@/types'

/**
 * SongDetailPage — 歌曲播放详情页（参考网易云音乐 / QQ 音乐的沉浸式播放页）
 * - 全屏封面模糊背景，随歌曲切换营造沉浸氛围
 * - 旋转黑胶唱片封面（播放中旋转，暂停时停转）
 * - 标题/艺术家/操作/属性 与唱片并排的 Hero 区
 * - 歌词与同专辑歌曲左右双栏（移动端纵向堆叠）
 * - 更多信息折叠面板：播放次数/文件大小/添加时间/最后播放/文件路径
 * - 底部内嵌播放控制台（与全局悬浮播放条同款）
 */
/**
 * 体积与日期的格式化交给 shared（Intl）：两者都随界面语言走——日期尤其明显
 * （中文「2024年1月1日」、英文 "Jan 1, 2024"），本地手写会把形态冻结成一种。
 * 缺失值仍用两种语言通用的破折号，不进字典。
 */

/**
 * 来源展示名。**必须在渲染期调用**：用户给来源起的名字与旧数据的源名是
 * 领域数据（原样透出），内置来源给的是文案键，再由 t 按当前语言取值——
 * 在这里返回中文字面量会把语言冻结在模块加载那一刻。
 */
function sourceName(track: Track, librarySources: LibrarySourceConfig[], t: AppTranslator): string {
  // 网络存储曲目：显示用户给该来源起的名字（如「家里的群晖」）。
  // 必须放在 onlineSource 判断之前——远端曲目没有 onlineSource，
  // 落到最后的兜底分支会被显示成「本地」，与事实完全相反
  if (track.sourceId) {
    const named = librarySources.find((s) => s.id === track.sourceId)?.name
    return named || t('nav.source.storage')
  }
  // 存量数据兼容：旧版本内置源的 onlineSource 值仍可识别展示
  if (track.onlineSourceName) return track.onlineSourceName
  if (track.onlineSource === 'netease') return t('player.source.netease')
  if (track.onlineSource === 'qq') return t('player.source.qqMusic')
  if (track.onlineSource === 'kugou') return t('player.source.kugou')
  return track.onlineSource ? t('player.source.onlineMusic') : t('nav.source.local')
}

/**
 * 曲目位置的可读展示。
 * 网络存储曲目的 track.path 是内部存储坐标（`<协议前缀>:<sourceId>/<相对路径>`），
 * 直接显示会让用户看到一个毫无意义的内部串；这里剥掉来源前缀只留相对路径，
 * 来源名已经在标题上方展示过。本机曲目照旧显示完整路径。
 *
 * 前缀形状由 shared 的 `storagePathPrefix` 唯一决定，不在本层复写字面量：
 * 前缀一旦调整，这里自动跟上。
 */
function displayLocation(track: Track): string {
  if (!track.sourceId) return track.path
  const prefix = storagePathPrefix(track.sourceId)
  return track.path.startsWith(prefix) ? track.path.slice(prefix.length) : track.path
}

/** 歌词预览：按所查看曲目加载歌词，自身订阅进度以同步高亮 */
function TrackLyrics({ track, onLineClick, className, large }: { track: Track; onLineClick: (time: number) => void; className?: string; large?: boolean }) {
  const t = useT()
  // null = 加载中，'' = 无歌词，其他 = 歌词文本
  const [lrc, setLrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLrc(null)
    loadLyricsForTrack(track)
      .then((text) => {
        if (!cancelled) setLrc(text || '')
      })
      .catch((err) => {
        // 收敛到空态：lrc 停在 null 就是「正在搜索歌词…」永久转圈，
        // 任何加载失败都必须给出一个终态
        console.warn('[lyrics] 详情页歌词加载失败:', track.id, err)
        if (!cancelled) setLrc('')
      })
    return () => {
      cancelled = true
    }
    // 只依赖原始字段：track 对象在封面回填 / rehydrate 时会被换成新引用，依赖整个对象
    // 会让歌词重新加载，一次失败的超时搜索就会把已经显示的歌词清成「暂无歌词」
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track.id, track.title, track.artist, track.album, track.duration])

  if (lrc === null) {
    return (
      <p className="font-text text-[14px] text-white/50 py-10 text-center tracking-[-0.15px]">
        {t('player.lyrics.searching')}
      </p>
    )
  }

  return (
    <LyricsView
      lyricsText={lrc}
      className={className ?? 'h-[300px]'}
      large={large}
      onLineClick={onLineClick}
    />
  )
}

/** 旋转黑胶唱片：封面嵌在唱片中心，播放中匀速旋转 */
function VinylCover({ track, spinning }: { track: Track; spinning: boolean }) {
  return (
    <div className="relative">
      {/* 注意：此处不铺 blur 光晕——光晕溢出唱片顶部时会被滚动容器顶边裁切，
          在标题栏下方形成一条横向亮度断层线；氛围光由 App 层沉浸背景统一提供 */}
      {/* 唱片本体：旋转层 */}
      <div className={cn('vinyl-disc relative aspect-square rounded-full', spinning && 'is-playing')}>
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="w-[62%] aspect-square rounded-full overflow-hidden ring-1 ring-white/[0.08] bg-[#0b0c0f]">
            <CoverImage track={track} alt={track.title} className="w-full h-full object-cover" />
          </div>
        </div>
      </div>
      {/* 静态高光：不随唱片旋转，模拟顶部打光 */}
      <div
        aria-hidden
        className="absolute inset-0 rounded-full pointer-events-none"
        style={{ background: 'radial-gradient(circle at 30% 22%, rgba(255,255,255,.13), transparent 46%)' }}
      />
    </div>
  )
}

export function SongDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const t = useT()
  const locale = useLocale()
  // 返回兜底：历史栈底（冷启动直达详情等）时 navigate(-1) 是 no-op，回主屏
  const goBack = useGoBack()
  // 专辑列表点当前曲不重复 push 同路径，避免返回时「退回」同一页
  const openSongDetail = useOpenSongDetail()
  // 同专辑曲目列表用去重后的曲库：同一首歌在多来源都有时只列一份，
  // 否则详情页的「来自专辑」会重复出现同一首
  const { tracks } = useDisplayTracks()
  const toggleLike = useLibraryStore((s) => s.toggleLike)
  const likedTracks = useLibraryStore((s) => s.likedTracks)
  // 网络存储来源：用于把曲目的 sourceId 显示成用户起的来源名（而不是笼统的「本地」）
  const librarySources = useLibraryStore((s) => s.librarySources)
  const playlists = usePlaylistStore((s) => s.playlists)
  const addTracksToPlaylist = usePlaylistStore((s) => s.addTracksToPlaylist)
  const createPlaylist = usePlaylistStore((s) => s.createPlaylist)
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const isPlaying = usePlayerStore((s) => s.isPlaying)

  // 在线歌曲下载（共享 hook）：仅在线曲目在更多菜单中展示下载项
  const { downloadingIds, download: handleDownloadTrack } = useDownloadOnlineTrack()

  const [showNewPlaylistDialog, setShowNewPlaylistDialog] = useState(false)
  const [newPlName, setNewPlName] = useState('')
  const [showMoreInfo, setShowMoreInfo] = useState(false)

  // 跟随当前播放曲目：在详情页内切换歌曲（下一首/上一首/队列自动切换）时，详情页同步切换
  const lastTrackIdRef = useRef<string | null>(currentTrack?.id ?? null)
  useEffect(() => {
    const curId = currentTrack?.id ?? null
    if (curId !== lastTrackIdRef.current && curId && curId !== id) {
      navigate(`/song/${curId}`, { replace: true })
    }
    lastTrackIdRef.current = curId
  }, [currentTrack, id, navigate])

  const recentPlayedTracks = useLibraryStore((s) => s.recentPlayedTracks)
  // 从曲库查找，找不到则回退到播放器队列（如在线搜索的歌曲），
  // 再回退到最近播放记录（在线歌曲不在曲库/队列中时仍可查看）
  const track = useMemo(() => {
    const fromLibrary = tracks.find((t) => t.id === id)
    if (fromLibrary) return fromLibrary
    const fromQueue = usePlayerStore
      .getState()
      .queue.find((t) => t.id === id)
    if (fromQueue) return fromQueue
    return recentPlayedTracks.find((t) => t.id === id) || null
  }, [id, tracks, recentPlayedTracks])

  const isLiked = track ? likedTracks.has(track.id) : false
  const isCurrent = !!track && currentTrack?.id === track.id

  // 同专辑歌曲（同专辑同艺术家，按音轨号排序，包含当前歌曲用于整张播放）
  const albumTracks = useMemo(() => {
    if (!track || !track.album) return []
    return tracks
      .filter((t) => t.album === track.album && t.artist === track.artist)
      .sort((a, b) => (a.trackNumber || 0) - (b.trackNumber || 0))
  }, [track, tracks])

  const handlePlay = () => {
    if (!track) return
    const player = usePlayerStore.getState()
    if (isCurrent) {
      player.togglePlay()
      return
    }
    if (albumTracks.length > 0) {
      const idx = albumTracks.findIndex((t) => t.id === track.id)
      player.playQueue(albumTracks, idx < 0 ? 0 : idx)
    } else {
      // 在线曲目（如从最近播放进入）播放地址可能已过期：取址由 playTrack 内部完成，
      // 当前曲目会立即切到这首歌（详情页立刻显示），不必在这里阻塞等待
      player.playTrack(track)
    }
  }

  const handlePlayNext = () => {
    if (track) usePlayerStore.getState().addToPlayNext(track)
  }

  const handleAddToQueue = () => {
    if (track) usePlayerStore.getState().addToQueue(track)
  }

  const handleAddToPlaylist = (playlistId: string) => {
    if (track) addTracksToPlaylist(playlistId, [track.id])
  }

  const handleCreateAndAdd = () => {
    if (newPlName.trim() && track) {
      const pl = createPlaylist(newPlName.trim())
      addTracksToPlaylist(pl.id, [track.id])
      setNewPlName('')
      setShowNewPlaylistDialog(false)
    }
  }

  // 歌曲属性（展示区直接可见）：年份 / 流派 / 时长 / 音轨号，
  // 缺失项不渲染，避免出现「流派 —」这类空占位。
  // ⚠️ label 存**文案键**而不是译文：useMemo 只在 track 变化时重算，
  // 存字符串会把语言冻结在首次渲染的那一刻（切语言后属性名不跟着变）
  const quickFacts = useMemo<{ icon: LucideIcon; label: MessageKey; value: string }[]>(() => {
    if (!track) return []
    const facts: { icon: LucideIcon; label: MessageKey; value: string }[] = []
    if (track.year) facts.push({ icon: Calendar, label: 'player.facts.year', value: String(track.year) })
    if (track.genre) facts.push({ icon: Tag, label: 'player.facts.genre', value: track.genre })
    if (track.duration) facts.push({ icon: Clock, label: 'common.label.duration', value: formatTime(track.duration) })
    if (track.trackNumber) facts.push({ icon: Layers, label: 'player.facts.trackNumber', value: `#${track.trackNumber}` })
    return facts
  }, [track])

  // 曲库属性（默认收起，展开后可见）。label 同样存键；数值里三处依赖语言：
  // 播放次数（{count} 的复数形态）、文件大小与两个日期（Intl 格式化）
  const statItems = useMemo<{ icon: LucideIcon; label: MessageKey; value: string }[]>(() => {
    if (!track) return []
    return [
      {
        icon: BarChart3,
        label: 'player.facts.playCount',
        value: t('player.facts.playCount', { count: track.playCount || 0 }),
      },
      {
        icon: HardDrive,
        label: 'player.facts.fileSize',
        value: track.fileSize ? formatBytes(track.fileSize, locale) : '—',
      },
      {
        icon: History,
        label: 'player.facts.addedAt',
        value: track.addedAt ? formatDate(track.addedAt, locale) : '—',
      },
      {
        icon: History,
        label: 'player.facts.lastPlayed',
        value: track.lastPlayedAt ? formatDate(track.lastPlayedAt, locale) : t('player.facts.neverPlayed'),
      },
    ]
  }, [track, t, locale])

  if (!track) {
    return (
      <div className="flex flex-col h-full px-8 pt-8 pb-4">
        <div className="flex-1 flex flex-col items-center justify-center">
          <div className="relative mb-6">
            <div className="absolute -inset-16 bg-gradient-to-b from-mint/[0.06] to-transparent rounded-full blur-3xl" />
            <div className="relative w-[120px] h-[120px] rounded-[24px] bg-white/[0.03] border border-white/[0.08] flex items-center justify-center">
              <Music2 className="h-[52px] w-[52px] text-mint-text/60" strokeWidth={1} />
            </div>
          </div>
          <EmptyTitle>{tracks.length === 0 ? t('player.detail.loading') : t('player.detail.notFound')}</EmptyTitle>
          <EmptyText className="text-white/50">
            {tracks.length === 0
              ? t('player.detail.loadingHint', { library: t('nav.item.library') })
              : t('player.detail.removed')}
          </EmptyText>
          <button
            onClick={goBack}
            className="pill pill-lg pill-mint"
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={1.6} />
            {t('player.detail.goBack')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="relative flex flex-col min-h-full">
      {/* 沉浸式封面背景已提升到 App 层（覆盖标题栏区域），此处仅渲染前景内容 */}
      {/* 前景内容：收窄居中成列，Hero/歌词/专辑共用同一视觉轴，避免宽屏下内容松散 */}
      {/* 桌面端滚动容器上延到窗口顶（裁切边移出可视区），故 md 以上需补一条浮层带
          的高度（--titleband-h）加上本页自己的 pt-8，返回按钮同理下移 16px */}
      <div className="relative mx-auto w-full max-w-[1160px] 2xl:max-w-[1400px] ultrawide:max-w-[1560px] px-4 md:px-8 pt-4 md:pt-[calc(var(--titleband-h)+32px)] short:md:pt-[calc(var(--titleband-h)+16px)] pb-32 squat:pb-24">
        {/* 返回：圆形玻璃按钮，绝对定位悬浮左上角，与 Hero 同行，不独占一行以压缩纵向空间 */}
        <button
          onClick={goBack}
          aria-label={t('common.action.back')}
          title={t('common.action.back')}
          className="glass-saved-button absolute left-2 md:left-4 top-2 md:top-[calc(var(--titleband-h)+16px)] z-10 w-10 h-10 rounded-full flex items-center justify-center text-white/85 hover:text-white transition-colors duration-200 ease-apple"
        >
          <ArrowLeft className="h-[18px] w-[18px]" strokeWidth={1.6} />
        </button>

        {/* 宽屏（lg+）双栏：左栏 = 唱片 + 歌曲信息 + 专辑曲目，右栏 = 歌词列，
            修复此前单列纵向堆叠在全屏/宽屏下两侧留白多、歌词卡拉得过宽显得空旷的问题 */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-12 xl:gap-20 lg:items-center">
          <div className="min-w-0">
        {/* Hero：黑胶唱片 + 歌曲信息（宽屏左栏内改为纵向堆叠居中） */}
        {/* ⚠️ 矮屏（高 ≤780，见 lib/viewportTiers）：lg 档的竖排 + 320px 唱片在
            1280×600 / 915×412 这类屏幕比例下必然把标题与操作按钮推到窗口底部、
            被悬浮播放条永久遮住（.tmp-aspect 实测截图）。`short:lg:flex-row` 把
            宽档竖排改回横排，纵向占用从 ~560px 压到 ~260px；宽度档位与间距都不动，
            所以 1280×800（Electron 默认窗口）及以上的观感逐像素不变 */}
        <section className="flex flex-col md:flex-row items-center gap-6 md:gap-12 lg:flex-col short:lg:flex-row lg:gap-8 short:lg:gap-8">
          {/* 唱片：移动端居中缩小，桌面端放大；宽屏左栏纵向堆叠时进一步放大 */}
          {/* 矮屏下限 200px：唱片是详情页的视觉主体，再小就只剩一个黑圆；
              横排下它与右侧标题块并置，200px 正好与标题块（~180px）等高 */}
          <div className="w-[min(56vw,240px)] md:w-[260px] lg:w-[320px] xl:w-[360px] 2xl:w-[400px] short:lg:w-[200px] flex-shrink-0">
            <VinylCover track={track} spinning={isCurrent && isPlaying} />
          </div>

          {/* 标题 + 操作 + 属性（宽屏左栏内整体居中） */}
          <div className="flex-1 min-w-0 flex flex-col items-center md:items-start text-center md:text-left lg:items-center lg:text-center">
            <p className="inline-flex items-center gap-1.5 font-text text-[11px] font-semibold uppercase tracking-[0.16em] text-mint-text/80 mb-3">
              <Radio className="h-3 w-3" strokeWidth={1.8} />
              {t('player.detail.tagline', { source: sourceName(track, librarySources, t) })}
            </p>
            <PageTitle className="break-words">{track.title}</PageTitle>
            <p className="font-text text-[15px] md:text-[16px] text-white/65 mt-2 tracking-[-0.224px]">
              {track.artist}
              {track.album ? <span className="text-white/50"> · {track.album}</span> : null}
            </p>

            {/* 操作按钮 */}
            <div className="flex items-center gap-2.5 mt-5">
              <Button variant="primary" size="lg" onClick={handlePlay}>
                {isCurrent && isPlaying ? (
                  <Pause className="h-4 w-4 mr-1.5" fill="currentColor" strokeWidth={1.5} />
                ) : (
                  <Play className="h-4 w-4 mr-1.5 ml-0.5" fill="currentColor" strokeWidth={1.5} />
                )}
                {isCurrent && isPlaying ? t('common.action.pause') : t('common.action.play')}
              </Button>

              <Button
                variant="utility"
                size="icon"
                className={cn('h-11 w-11', isLiked && 'text-coral')}
                onClick={() => toggleLike(track.id)}
                title={isLiked ? t('player.like.remove') : t('player.like.add')}
              >
                <Heart className={cn('h-[18px] w-[18px]', isLiked && 'fill-coral')} strokeWidth={1.6} />
              </Button>

              {/* 播放系列操作（速度 / 睡眠定时器）。与收藏同为 icon 档的次级按钮：
                  这两项是「播放过程中的调节」，不该藏进右侧「更多」的业务菜单里
                  （那里是加队列/下载/加歌单等对曲目的操作，语义不同）。
                  速度项在移动端由组件内部按能力隐藏（原生桥无变速通道） */}
              <div className="h-11 w-11 flex items-center justify-center [&>button]:!w-11 [&>button]:!h-11">
                <PlaybackExtrasMenu align="start" />
              </div>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="utility" size="icon" className="h-11 w-11" title={t('player.detail.moreActions')}>
                    <MoreHorizontal className="h-[18px] w-[18px]" strokeWidth={1.6} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-52">
                  <DropdownMenuItem onClick={handlePlayNext}>
                    <ListEnd className="h-4 w-4 mr-2" strokeWidth={1.5} />
                    {t('player.detail.playNext')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleAddToQueue}>
                    <Plus className="h-4 w-4 mr-2" strokeWidth={1.5} />
                    {t('player.detail.addToQueue')}
                  </DropdownMenuItem>
                  {/* 下载：在线曲目才提供（本地曲目已在磁盘上）。判据不看 onlineUrl——
                      最近播放/歌单导入的在线曲目快照按约定剥离了过期的直链，
                      用地址判定会让这些在线歌曲没有下载入口，地址在下载时按需重取 */}
                  {isDownloadableOnlineTrack(track) && (
                    <DropdownMenuItem
                      onClick={() => handleDownloadTrack(track)}
                      disabled={downloadingIds.has(track.id)}
                    >
                      {downloadingIds.has(track.id) ? (
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" strokeWidth={1.5} />
                      ) : (
                        <Download className="h-4 w-4 mr-2" strokeWidth={1.5} />
                      )}
                      {t('player.detail.download')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  {playlists.length > 0 &&
                    playlists.map((pl) => (
                      <DropdownMenuItem key={pl.id} onClick={() => handleAddToPlaylist(pl.id)}>
                        <ListMusic className="h-4 w-4 mr-2 opacity-50" strokeWidth={1.5} />
                        {pl.name}
                      </DropdownMenuItem>
                    ))}
                  <DropdownMenuItem onClick={() => setShowNewPlaylistDialog(true)}>
                    <Plus className="h-4 w-4 mr-2 opacity-50" strokeWidth={1.5} />
                    {t('player.detail.newPlaylistAndAdd')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => toggleLike(track.id)}>
                    <Heart className={cn('h-4 w-4 mr-2', isLiked && 'fill-coral text-coral')} strokeWidth={1.5} />
                    {isLiked ? t('player.like.remove') : t('player.like.add')}
                  </DropdownMenuItem>
                  {/* 曲库级动作：只对在库曲目显示（在线曲目 path 为空，不在曲库里，
                      与其让用户点了发现「移除不了」，不如不显示）；
                      「在文件夹中显示」按平台能力决定是否显示 */}
                  {track.path && (
                    <>
                      <DropdownMenuSeparator />
                      {canRevealInFolder() && (
                        <DropdownMenuItem onClick={() => revealTrackInFolder(track.id, t('common.state.failed'))}>
                          <FolderOpen className="h-4 w-4 mr-2" strokeWidth={1.5} />
                          {t('library.action.revealInFolder')}
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onClick={() => requestRemoveTrackFromLibrary(track)}>
                        <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.5} />
                        {t('library.action.removeFromLibrary')}
                      </DropdownMenuItem>
                      {canDeleteTrackFile() && (
                        <DropdownMenuItem onClick={() => requestDeleteTrack(track)} className="text-coral focus:text-coral">
                          <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.5} />
                          {t('library.action.deleteTrack')}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {/* 歌曲属性：年份/流派/时长/音轨 */}
            {quickFacts.length > 0 && (
              <div className="flex flex-wrap items-center justify-center md:justify-start gap-2 mt-5">
                {quickFacts.map(({ icon: Icon, label, value }) => (
                  <span
                    key={label}
                    className="inline-flex items-center gap-1.5 h-7 pl-2.5 pr-3 rounded-full bg-white/[0.04] border border-white/[0.08]"
                  >
                    <Icon className="h-3.5 w-3.5 text-mint-text/60 flex-shrink-0" strokeWidth={1.6} />
                    <span className="font-text text-[11px] text-white/50 tracking-[-0.12px]">{t(label)}</span>
                    <span className="font-text text-[12px] font-semibold text-white/85 tracking-[-0.12px]">{value}</span>
                  </span>
                ))}
              </div>
            )}

          </div>
        </section>
          </div>

          {/* 歌词：宽屏右栏独占一列，当前行居中滚动；窄屏回退为 Hero 下方整行。
              无框悬浮设计：歌词直接浮于沉浸背景上（与左栏信息一致，不包卡片），
              上下渐隐由 LyricsView 自带渐变 mask 负责 */}
          {/* 矮屏高度收敛：`calc(100vh-220px)` 在 600px 高窗口算出 380px、又被
              min-h-[480px] 顶回 480px，加 Hero 后整页 ~800px 塞进 600px 视口，
              超出部分滚掉、正好落在悬浮播放条背后。矮屏档改为固定 340px
              （约 9 行歌词 + 上下渐隐，够用），并解除 480px 下限 */}
          <section className="mt-10 md:mt-12 lg:mt-0 lg:h-[calc(100vh-220px)] lg:min-h-[480px] lg:max-h-[760px] short:lg:h-[340px] short:lg:min-h-0 short:lg:max-h-[420px] short:mt-8">
            <div className="h-[360px] md:h-[480px] lg:h-full">
              <TrackLyrics
                track={track}
                className="h-full"
                large
                onLineClick={(time) => usePlayerStore.getState().seekTo(time)}
              />
            </div>
          </section>
        </div>

        {/* 更多信息 — 默认收起保持紧凑，置于双栏下方 */}
        <section className="mt-6 md:mt-8">
          <button
            onClick={() => setShowMoreInfo((v) => !v)}
            className="inline-flex items-center gap-1.5 font-text text-[12px] font-semibold text-white/50 hover:text-mint-text transition-colors duration-200 ease-apple"
          >
            <ChevronDown
              className={cn('h-3.5 w-3.5 transition-transform duration-200', showMoreInfo && 'rotate-180')}
              strokeWidth={1.8}
            />
            {t('player.detail.moreInfo')}
          </button>
          {showMoreInfo && (
            <div className="mt-4 rounded-[16px] bg-white/[0.03] border border-white/[0.08] backdrop-blur-ds p-5">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-5">
                {statItems.map(({ icon: Icon, label, value }) => (
                  <div key={label} className="flex items-center gap-3 min-w-0">
                    <Icon className="h-4 w-4 text-mint-text/60 flex-shrink-0" strokeWidth={1.5} />
                    <div className="min-w-0">
                      <p className="font-text text-[11px] text-white/50 tracking-[-0.12px]">{t(label)}</p>
                      <p className="font-text text-[14px] font-semibold text-white/90 truncate tracking-[-0.224px]">
                        {value}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
              {track.path && (
                <p className="flex items-center gap-1.5 mt-4 font-text text-[12px] text-white/50 tracking-[-0.12px]">
                  {track.sourceId ? (
                    <Cloud className="h-3.5 w-3.5 flex-shrink-0" strokeWidth={1.5} />
                  ) : (
                    <Folder className="h-3.5 w-3.5 flex-shrink-0" strokeWidth={1.5} />
                  )}
                  <span className="truncate">{displayLocation(track)}</span>
                </p>
              )}
            </div>
          )}
        </section>

        {/* 同专辑歌曲：独立成行，置于歌词下方 */}
        {albumTracks.length > 0 && (
          <section className="mt-8 md:mt-10">
            <GroupLabel className="block mb-3">
              {t('player.detail.fromAlbum', { album: track.album })}
            </GroupLabel>
            <div className="card-solid overflow-hidden">
              <div className="max-h-[340px] md:max-h-[420px] overflow-y-auto scrollbar-thin">
                {/* ⚠️ 回调参数不叫 t：会把上面 useT() 的翻译函数遮蔽掉，
                    title 里再调 t() 就变成「调用 Track」的运行时崩溃 */}
                {albumTracks.map((albumTrack, idx) => (
                  <div
                    key={albumTrack.id}
                    className={cn(
                      'row-hover group flex items-center gap-3 px-4 py-2 cursor-pointer border-b border-white/[0.05] last:border-0',
                      albumTrack.id === track.id && 'bg-white/[0.05]'
                    )}
                    onDoubleClick={() => {
                      usePlayerStore.getState().playQueue(albumTracks, idx)
                    }}
                  >
                    <span className="font-text text-[12px] text-white/50 w-5 text-right group-hover:hidden tabular-nums tracking-[-0.12px]">
                      {idx + 1}
                    </span>
                    <Play className="w-3.5 h-3.5 hidden group-hover:block text-mint-text" strokeWidth={1.8} />
                    {/* 封面图标 → 进入详情 */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        openSongDetail(albumTrack.id)
                      }}
                      className="w-10 h-10 rounded-[10px] bg-white/[0.04] flex items-center justify-center flex-shrink-0 overflow-hidden transition-transform duration-200 ease-apple hover:scale-105"
                      title={t('player.track.viewDetail')}
                    >
                      <CoverImage
                        track={albumTrack}
                        className="w-full h-full object-cover product-shadow"
                      />
                    </button>
                    <button
                      onClick={() => openSongDetail(albumTrack.id)}
                      className="flex-1 min-w-0 text-left"
                    >
                      <p
                        className={cn(
                          'font-text text-[14px] font-semibold truncate tracking-[-0.224px]',
                          albumTrack.id === track.id ? 'text-mint-text' : 'text-white/90'
                        )}
                      >
                        {albumTrack.title}
                      </p>
                      <p className="font-text text-[12px] text-white/50 truncate tracking-[-0.12px]">
                        {albumTrack.artist}
                      </p>
                    </button>
                    <span className="font-text text-[12px] text-white/50 tabular-nums w-10 text-right tracking-[-0.12px]">
                      {formatTime(albumTrack.duration)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}
      </div>

      {/* 播放条由 App 层全局悬浮实例统一提供（跨页面同一实例，位置不跳变），
          此处不再内嵌；底部留白避免内容被悬浮播放条遮挡 */}

      <Dialog open={showNewPlaylistDialog} onOpenChange={setShowNewPlaylistDialog}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('player.detail.newPlaylist')}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            placeholder={t('player.detail.newPlaylistPlaceholder')}
            value={newPlName}
            onChange={(e) => setNewPlName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleCreateAndAdd()
            }}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setShowNewPlaylistDialog(false)}>
              {t('common.action.cancel')}
            </Button>
            <Button variant="primary" onClick={handleCreateAndAdd}>{t('player.detail.createAndAdd')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
