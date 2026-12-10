import { create } from 'zustand'
import { platform } from '@/services/platform'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useT, appTranslate } from '@/i18n'
import { toast } from '@/components/common/Toast'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { Track } from '@/types'

/**
 * 曲目行「从曲库移除 / 删除歌曲 / 在文件夹中显示」三个动作的共用实现。
 *
 * 为什么抽出来而不是各菜单各写一份：曲目菜单在仓库里共有四套代码
 * （VirtualTrackTable 的行菜单、VirtualCardGrid 的卡片菜单、收藏页/最近播放页的
 * table 菜单、歌曲详情页的头部菜单）。「二次确认 + 能力探测 + 失败提示」一旦各处
 * 手写，必然出现「某处忘了确认」或「某处点了没反应」。
 *
 * 确认态放在**模块级 store**、弹层由 App 挂一次（RemoveTrackConfirmHost）：
 * 菜单行是虚拟化且 memo 的，把 Dialog 放进每一行会让上千行各持一份弹层状态，
 * 且滚动出视口时行会被卸载，弹层会在用户点确认之前凭空消失。
 */
/** 二次确认弹层要执行哪一种曲目动作 */
export type TrackRemoveMode = 'removeFromLibrary' | 'deleteFile'

interface RemoveTrackConfirmState {
  /** 待确认的曲目：null 表示弹层关闭 */
  pending: Track | null
  mode: TrackRemoveMode
  busy: boolean
  request: (track: Track, mode: TrackRemoveMode) => void
  cancel: () => void
  confirm: () => Promise<void>
}

const useRemoveTrackConfirm = create<RemoveTrackConfirmState>((set, get) => ({
  pending: null,
  mode: 'removeFromLibrary',
  busy: false,
  request: (track, mode) => set({ pending: track, mode }),
  cancel: () => {
    // 删除进行中不允许关闭：关掉弹层但删了一半，用户会以为没删
    if (get().busy) return
    set({ pending: null })
  },
  confirm: async () => {
    const { pending: target, mode } = get()
    if (!target) return
    set({ busy: true })
    try {
      if (mode === 'deleteFile') {
        // 失败必须让用户看见：静默关掉弹层会让用户以为删掉了，而文件还在
        try {
          await useLibraryStore.getState().trashTrack(target.id)
          // 曲库 records 已删，队列里指向这首歌的条目也要摘掉，
          // 否则切到它时是一个指向已删文件的空条目
          const queue = usePlayerStore.getState().queue
          const queueIndex = queue.findIndex((t) => t.id === target.id)
          if (queueIndex >= 0) usePlayerStore.getState().removeFromQueue(queueIndex)
        } catch (err) {
          // 原始原因（如 Linux 无 gio 时报的 "Failed to move item to trash"）是英文系统报错，
          // 直接弹给用户看不懂；面向用户只给本地化的结论，细节进控制台供排查。
          // 展示时间放宽到 8s：删除失败是需要用户确认「文件还在」的重要信息，4s 太短。
          console.warn('[library] 删除歌曲失败:', target.id, err)
          toast(appTranslate()('library.action.deleteTrackFailed'), { type: 'error', duration: 8000 })
        }
      } else {
        await useLibraryStore.getState().removeTrack(target.id)
      }
    } finally {
      set({ busy: false, pending: null })
    }
  },
}))

/** 请求从曲库移除（任意菜单项调用；真正的删除发生在确认之后） */
export function requestRemoveTrackFromLibrary(track: Track): void {
  useRemoveTrackConfirm.getState().request(track, 'removeFromLibrary')
}

/**
 * 请求**删除歌曲**（音频文件一并处理）。
 * 当前平台没有该能力时整项不渲染（判据见 canDeleteTrackFile），这里只做兜底。
 */
export function requestDeleteTrack(track: Track): void {
  useRemoveTrackConfirm.getState().request(track, 'deleteFile')
}

/**
 * 当前平台能否删除歌曲文件：桌面端走系统回收站、移动端移入隔离目录；
 * Web 端拿不到稳定的删除通道 → 方法不存在 → 菜单项不显示。
 */
export function canDeleteTrackFile(): boolean {
  return typeof platform.trashTrack === 'function'
}

/** 当前平台是否支持「在文件夹中显示」：UI 据它决定是否渲染菜单项，而不是点了才失败 */
export function canRevealInFolder(): boolean {
  return typeof platform.revealTrack === 'function'
}

/**
 * 在文件管理器中定位曲目。平台无此能力时直接返回（入口本就不该显示）。
 * 失败只给一句通用提示：文件已被外部删除 / 远端曲目没有本机文件 / 老版 preload
 * 对用户是同一件事——这个位置现在打不开。
 */
export async function revealTrackInFolder(trackId: string, failedLabel: string): Promise<void> {
  const reveal = platform.revealTrack
  if (typeof reveal !== 'function') return
  let ok: boolean
  try {
    ok = await reveal(trackId)
  } catch {
    ok = false
  }
  if (!ok) toast(failedLabel, { type: 'error' })
}

/**
 * 「从曲库移除」二次确认弹层。**全局挂一次**（见 App.tsx），任何页面的菜单都能唤起。
 *
 * 用仓库既有的 Dialog 组件而不是 window.confirm：原生弹窗在 Electron 里是阻塞式模态，
 * 且承载不了「只删记录、不删磁盘文件」这句需要独立排版的说明——而这句话正是
 * 本操作唯一的风险提示，用户对「移除 vs 删除」的预期差别很大。
 */
export function RemoveTrackConfirmHost() {
  const t = useT()
  const pending = useRemoveTrackConfirm((s) => s.pending)
  const mode = useRemoveTrackConfirm((s) => s.mode)
  const busy = useRemoveTrackConfirm((s) => s.busy)
  const cancel = useRemoveTrackConfirm((s) => s.cancel)
  const confirm = useRemoveTrackConfirm((s) => s.confirm)

  return (
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {mode === 'deleteFile' ? t('library.action.deleteTrack') : t('library.action.removeFromLibrary')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'deleteFile' ? t('library.action.deleteTrackHint') : t('library.action.removeFromLibraryHint')}
          </DialogDescription>
        </DialogHeader>
        {pending && (
          <p className="font-text text-[13px] text-white/85 truncate" title={pending.title}>
            {pending.title}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={cancel} disabled={busy}>
            {t('common.action.cancel')}
          </Button>
          <Button
            variant={mode === 'deleteFile' ? 'destructive' : 'secondary'}
            onClick={confirm}
            disabled={busy}
          >
            {mode === 'deleteFile' ? t('library.action.deleteTrack') : t('library.action.removeFromLibrary')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
