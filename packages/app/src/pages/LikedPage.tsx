import { useMemo } from 'react'
import { Heart, Play, Plus, ListEnd, ListPlus, Music, FolderOpen, MoreHorizontal, Trash2 } from 'lucide-react'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlayerStore } from '@/stores/playerStore'
import { dedupeTracksForDisplay } from '@aurora/shared'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useNavigate } from 'react-router-dom'
import { formatTime, cn, isDesktop } from '@/lib/utils'
import { LIBRARY_ROUTE, NAV_LABEL_KEYS } from '@/lib/routes'
import { useT } from '@/i18n'
import { PageLayout } from '@/components/PageLayout'
import { PageTitle, EmptyText, EmptyTitle } from '@/components/PageHeading'
import { CoverImage } from '@/components/common/CoverImage'
import {
  canRevealInFolder,
  canDeleteTrackFile,
  requestDeleteTrack,
  requestRemoveTrackFromLibrary,
  revealTrackInFolder,
} from '@/components/common/TrackLibraryActions'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export function LikedPage() {
  const t = useT()
  const navigate = useNavigate()
  const allTracks = useLibraryStore((s) => s.tracks)
  const toggleLiked = useLibraryStore((s) => s.toggleLiked)
  // 顺序很重要：先筛出「已收藏」，再在收藏集合内去重。
  // 若反过来先对全库去重，只会收藏了 NAS 副本、本机副本未收藏时，
  // 择优会选中本机副本并把唯一被收藏的那份隐藏掉，这首歌会从收藏页凭空消失
  const tracks = useMemo(
    () => dedupeTracksForDisplay(allTracks.filter((t) => t.liked)).tracks,
    [allTracks]
  )
  const playlists = usePlaylistStore((s) => s.playlists)
  const addTracksToPlaylist = usePlaylistStore((s) => s.addTracksToPlaylist)

  const handlePlay = (track: typeof tracks[0], idx: number) => {
    usePlayerStore.getState().playQueue(tracks, idx)
  }

  const handlePlayNext = (track: typeof tracks[0]) => {
    usePlayerStore.getState().addToPlayNext(track)
  }

  const handleAddToQueue = (track: typeof tracks[0]) => {
    usePlayerStore.getState().addToQueue(track)
  }

  const handleAddToPlaylist = (trackId: string, playlistId: string) => {
    addTracksToPlaylist(playlistId, [trackId])
  }

  return (
    <PageLayout
      header={
        // 与曲库页同款头部：标题左；搜索入口已上移到应用顶栏（全局常驻）
        <div className="flex items-end justify-between gap-4 mb-6 md:mb-8">
          <div className="min-w-0">
            <PageTitle>{t('library.liked.title')}</PageTitle>
          </div>
          {/* 搜索入口已上移到应用顶栏（全局常驻），页头不再放置 */}
        </div>
      }
    >
      {tracks.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center">
          <div className="relative mb-6">
            <div className="absolute -inset-16 bg-gradient-to-b from-coral/[0.06] to-transparent rounded-full blur-3xl" />
            <div className="relative w-[120px] h-[120px] rounded-[24px] bg-white/[0.03] border border-white/[0.08] flex items-center justify-center">
              <Heart className="h-[52px] w-[52px] text-coral/60" strokeWidth={1} />
            </div>
          </div>
          <EmptyTitle>{t('library.liked.empty.title')}</EmptyTitle>
          <EmptyText>{t('library.liked.empty.hint')}</EmptyText>
          <button
            onClick={() => navigate(LIBRARY_ROUTE)}
            className="pill pill-lg pill-mint"
          >
            <Music className="h-4 w-4" strokeWidth={1.6} />
            {t('library.action.goToLibrary', { label: t(NAV_LABEL_KEYS.library) })}
          </button>
        </div>
      ) : (
        // 列去留按**容器**宽度档位判定，与曲库歌曲行同源（见 globals.css 的容器查询档位）。
        // 视口断点（hidden md:table-cell）在车机竖屏上会误判：视口 800 过了 md，容器只剩 512。
        <div className="track-list-container flex-1 overflow-y-auto scrollbar-thin pr-2 -mr-2">
          <table className="track-row-table w-full font-text text-body">
            {/* 移动端空间宝贵，隐藏表头（列表语义已由双行布局表达） */}
            <thead className="hidden md:table-header-group">
              <tr className="border-b border-white/[0.08]">
                <th className="text-left py-2.5 px-3 font-semibold text-white/50 text-caption">{t('common.label.title')}</th>
                <th className="track-col-artist text-left py-2.5 px-3 font-semibold text-white/50 text-caption">{t('common.label.artist')}</th>
                <th className="track-col-album text-left py-2.5 px-3 font-semibold text-white/50 text-caption">{t('common.label.album')}</th>
                <th className="w-10"></th>
                <th className="text-right py-2.5 px-3 font-semibold text-white/50 text-caption w-16">{t('common.label.duration')}</th>
              </tr>
            </thead>
            <tbody>
              {tracks.map((track, idx) => (
                <ContextMenu key={track.id}>
                  <ContextMenuTrigger asChild>
                    <tr
                      className="row-hover cursor-pointer group border-b border-white/[0.05] last:border-0"
                      onClick={() => handlePlay(track, idx)}
                    >
                      {/* 标题列不声明宽度：表格是 table-layout: fixed（见 globals.css），
                          它吃掉剩余宽度，truncate 才有效。此处原先是 max-w-xs —— 那是
                          auto 布局下「想给上限」的写法，实际把表格撑得比容器还宽 */}
                      <td className="py-3.5 px-1.5 md:py-3.5 md:px-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              // 桌面端保留单击进详情；移动端与点击播放条一致：播放并打开全屏 Now Playing 浮层（不推进路由）
                              if (isDesktop()) navigate(`/song/${track.id}`)
                              else {
                                handlePlay(track, idx)
                                usePlaylistStore.getState().setMobileNowPlaying(true)
                              }
                            }}
                            title={t('library.action.viewDetails')}
                            className="w-11 h-11 rounded-[12px] bg-white/[0.04] flex items-center justify-center overflow-hidden flex-shrink-0 transition-transform duration-200 ease-apple hover:scale-105"
                          >
                            <CoverImage
                              track={track}
                              className="w-full h-full object-cover product-shadow"
                              fallback={<Heart className="h-4 w-4 text-coral/50" strokeWidth={1.5} />}
                            />
                          </button>
                          <div className="min-w-0">
                            <span className="block font-semibold text-[14px] truncate text-white">{track.title}</span>
                            {/* 移动端 / 窄容器隐藏艺术家列，改为标题下方第二行展示 */}
                            <span className="track-artist-inline block md:hidden text-[12px] text-white/50 truncate mt-0.5">{track.artist}</span>
                          </div>
                        </div>
                      </td>
                      <td className="track-col-artist py-2.5 px-3 text-white/50 truncate max-w-40 hidden md:table-cell">{track.artist}</td>
                      <td className="track-col-album py-2.5 px-3 text-white/50 truncate max-w-48 hidden md:table-cell">{track.album}</td>
                      <td className="py-2 px-1 md:py-2.5 md:px-2 w-10">
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleLiked(track.id)
                          }}
                          // 移动端无 hover，收藏按钮需常显；桌面端保持 hover 显示
                          className="btn-icon opacity-100 md:opacity-0 md:group-hover:opacity-100"
                        >
                          <Heart
                            className={cn('h-4 w-4', track.liked ? 'text-coral fill-coral' : 'text-white/40')}
                            strokeWidth={1.7}
                          />
                        </button>
                      </td>
                      <td className="py-2 pr-1.5 pl-1 md:py-2.5 md:px-3 text-right text-white/50 text-caption tabular-nums w-12 md:w-16">{formatTime(track.duration)}</td>
                      {/* 触屏端没有右键与 hover：「更多操作」必须常显，否则曲库级动作
                          （含删除歌曲）在手机上不可达 */}
                      <td className="md:hidden py-2 pr-1.5 w-8">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              title={t('library.action.moreActions')}
                              aria-label={t('library.action.moreActions')}
                              onClick={(e) => e.stopPropagation()}
                              className="btn-icon opacity-100 data-[state=open]:opacity-100"
                            >
                              <MoreHorizontal className="h-4 w-4" strokeWidth={1.5} />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-52">
                            <DropdownMenuItem onClick={() => handlePlay(track, idx)}>
                              <Play className="h-4 w-4 mr-2" strokeWidth={1.5} />
                              {t('common.action.play')}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => toggleLiked(track.id)}>
                              <Heart className="h-4 w-4 mr-2 text-coral fill-coral" strokeWidth={1.5} />
                              {t('library.action.unlike')}
                            </DropdownMenuItem>
                            {track.path && canDeleteTrackFile() && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem onClick={() => requestDeleteTrack(track)} className="text-coral focus:text-coral">
                                  <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.5} />
                                  {t('library.action.deleteTrack')}
                                </DropdownMenuItem>
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </td>
                    </tr>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-52">
                    <ContextMenuItem onClick={() => handlePlay(track, idx)}>
                      <Play className="h-4 w-4 mr-2" strokeWidth={1.5} />
                      {t('common.action.play')}
                    </ContextMenuItem>
                    <ContextMenuItem onClick={() => handlePlayNext(track)}>
                      <ListEnd className="h-4 w-4 mr-2" strokeWidth={1.5} />
                      {t('library.action.playNext')}
                    </ContextMenuItem>
                    <ContextMenuItem onClick={() => handleAddToQueue(track)}>
                      <Plus className="h-4 w-4 mr-2" strokeWidth={1.5} />
                      {t('library.action.addToQueue')}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuSub>
                      <ContextMenuSubTrigger>
                        <ListPlus className="h-4 w-4 mr-2" strokeWidth={1.5} />
                        {t('library.action.addToPlaylist')}
                      </ContextMenuSubTrigger>
                      <ContextMenuSubContent className="w-48">
                        {playlists.length === 0 ? (
                          <div className="px-2 py-1.5 text-sm text-white/50">{t('library.playlist.empty')}</div>
                        ) : (
                          playlists.map((pl) => (
                            <ContextMenuItem key={pl.id} onClick={() => handleAddToPlaylist(track.id, pl.id)}>
                              <ListPlus className="h-4 w-4 mr-2 opacity-50" strokeWidth={1.5} />
                              {pl.name}
                            </ContextMenuItem>
                          ))
                        )}
                      </ContextMenuSubContent>
                    </ContextMenuSub>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={() => toggleLiked(track.id)}>
                      <Heart className="h-4 w-4 mr-2 text-coral fill-coral" strokeWidth={1.5} />
                      {t('library.action.unlike')}
                    </ContextMenuItem>
                    {/* 曲库级动作：只对在库曲目显示（在线快照 path 为空，不在曲库里）；
                        「在文件夹中显示」按平台能力决定是否显示 */}
                    {track.path && (
                      <>
                        <ContextMenuSeparator />
                        {canRevealInFolder() && (
                          <ContextMenuItem onClick={() => revealTrackInFolder(track.id, t('common.state.failed'))}>
                            <FolderOpen className="h-4 w-4 mr-2" strokeWidth={1.5} />
                            {t('library.action.revealInFolder')}
                          </ContextMenuItem>
                        )}
                        <ContextMenuItem onClick={() => requestRemoveTrackFromLibrary(track)}>
                          <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.5} />
                          {t('library.action.removeFromLibrary')}
                        </ContextMenuItem>
                        {canDeleteTrackFile() && (
                          <ContextMenuItem onClick={() => requestDeleteTrack(track)} className="text-coral focus:text-coral">
                            <Trash2 className="h-4 w-4 mr-2" strokeWidth={1.5} />
                            {t('library.action.deleteTrack')}
                          </ContextMenuItem>
                        )}
                      </>
                    )}
                  </ContextMenuContent>
                </ContextMenu>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PageLayout>
  )
}
