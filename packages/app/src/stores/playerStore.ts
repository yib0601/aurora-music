import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { RepeatMode, ShuffleMode, Track } from '@/types'
import {
  togglePlayPause as audioTogglePlayPause,
  playTrack as audioPlayTrack,
  setVolume as audioSetVolume,
  seekTo as audioSeekTo,
  setMuted as audioSetMuted,
  stopPlayback as audioStopPlayback,
  onCurrentTrackLoad,
  hasCurrentHowl,
  pausePlayback as audioPausePlayback,
  resumePlayback as audioResumePlayback,
  setPlaybackRate as audioSetPlaybackRate,
} from '@/services/audio.service'
import { audioEvents } from '@/services/audioEvents'
import { resolveCachedAudioSrc } from '@/services/audioCache.service'
import { toast } from '@/components/common/Toast'
import { appTranslate } from '@/i18n'
import { shouldTreatAsNoticeClip } from '@/lib/audioGuard'
import { normalizePlaybackRate } from '@/lib/playbackRate'
import { needsScriptResolve } from '@/lib/scriptSourceResolve'
import { needsStorageResolve } from '@/lib/storageTrack'
import { sleepEndsAtFromNow, sleepRemainingMs } from '@/lib/sleepTimer'
import {
  isNativePlayerAvailable,
  startNativeService,
  stopNativeService,
  toQueueItems,
  nativePlayQueue,
  nativeSyncQueue,
  nativePause,
  nativeResume,
  nativeSeekTo,
  nativeSetVolume,
  nativeNext,
  nativePrevious,
  nativePlayAt,
  nativeStopEngine,
  nativeGetState,
  onPlaybackEvent,
} from '@/services/mediaSession'

interface PlayerState {
  currentTrack: Track | null
  isPlaying: boolean
  progress: number
  duration: number
  volume: number
  muted: boolean
  queue: Track[]
  currentIndex: number
  repeatMode: RepeatMode
  shuffleMode: ShuffleMode
  shuffleHistory: number[]

  /**
   * 正在取址的曲目 id：点播在线曲目后、拿到播放地址前的过渡态。
   * 此时 currentTrack 已经是这首歌，只是还没出声，播放条据此显示加载指示。
   */
  resolvingTrackId: string | null

  /**
   * 播放速率（1 = 原速）。
   *
   * 只在**桌面端**真正生效：桌面走 Howler（`howl.rate(v)`），移动端走原生
   * MediaPlayer 桥，而 MediaSessionPlugin 没有变速通道（见 mediaSession.ts）。
   * UI 侧按 `isPlaybackRateAvailable()` 判据隐藏入口，不假装生效。
   */
  playbackRate: number

  /**
   * 睡眠定时器的结束时间戳（毫秒）；null = 未设置。
   *
   * ⚠️ 刻意**不持久化**（见 partialize）：定时器是「本次会话内 N 分钟后暂停」
   * 的意图，跨重启保留会让用户第二天开应用时被一条自己早已忘记的规则打断。
   * 「重启即失效」是经过考虑的决定，不是遗漏。
   *
   * ⚠️ 同样刻意**不存剩余秒数**：只存结束时刻，剩余量由「现在」推导
   * （见 sleepRemainingMs）。后台节流下递减计数会严重失真。
   */
  sleepEndsAt: number | null

  playTrack: (track: Track) => Promise<void>
  playQueue: (tracks: Track[], startIndex?: number) => Promise<void>
  addToQueue: (track: Track) => void
  addToPlayNext: (track: Track) => void
  removeFromQueue: (index: number) => void
  clearQueue: () => void
  togglePlay: () => void
  play: () => void
  pause: () => void
  next: () => void
  previous: () => void
  seekTo: (seconds: number) => void
  setVolume: (volume: number) => void
  toggleMute: () => void
  setPlaybackRate: (rate: number) => void
  /** 设置睡眠定时器：minutes 分钟后暂停播放；null 表示取消 */
  setSleepTimer: (minutes: number | null) => void
  cancelSleepTimer: () => void
  toggleShuffle: () => void
  cycleRepeat: () => void
  cyclePlayMode: () => void
  setCurrentIndex: (index: number) => void
  setIsPlaying: (playing: boolean) => void
  setProgress: (progress: number) => void
  setDuration: (duration: number) => void
  reset: () => void
  restorePlayback: () => void
}

const initialState = {
  currentTrack: null,
  isPlaying: false,
  progress: 0,
  duration: 0,
  volume: 0.7,
  muted: false,
  queue: [],
  currentIndex: -1,
  repeatMode: 'off' as RepeatMode,
  shuffleMode: 'on' as ShuffleMode,
  shuffleHistory: [] as number[],
  resolvingTrackId: null as string | null,
  playbackRate: 1,
  sleepEndsAt: null as number | null,
}

/**
 * 持久化前剥离已过期的在线播放地址，保留曲目元信息。
 *
 * 只剥 onlineUrl：那是歌源返回的临时直链（有效期常只有几十分钟）。
 * remoteUrl（aurora-remote://<sourceId>/...）绝不能剥——它由来源配置推导，
 * 只要来源还在就一直有效，剥掉会让远端曲目重启后变成不可播放。
 */
function stripOnlineUrl(track: Track | null): Track | null {
  if (!track || !track.onlineUrl) return track
  // 源给的定位令牌与直链同命运：令牌依赖上游、重启后未必有效，
  // 交由播放时的按需取址重建，因此这里随 onlineUrl 一起剥离。
  // onlineQuality 同样描述「这一次取址」，地址剥了它就没有意义，一并剥离。
  const { onlineUrl: _url, trackRef: _ref, onlineQuality: _quality, ...rest } = track
  return rest as Track
}

/**
 * 是否为「网络来源」曲目：地址易失或依赖网络。
 *
 * 用途是区分「本地文件坏了」与「这条网络音频这次没播成」：前者移出队列，后者保留条目。
 * 在线曲目会先换源、仍不行再顺序跳过（见 recoverPlaybackFailure），但**不**把条目踢出队列；
 * 远端媒体库（NAS）失败多半是盘不可达，停住提示、不做逐首跳过 ——
 * 否则 NAS 短暂不可达就会把整张歌单吃光。
 *
 * ⚠️ 判据必须包含「带在线身份但**还没取到地址**」的曲目（只有 onlineSource /
 * onlineId / trackRef）：惰性取址的源在点播前就是这样一条空地址条目，
 * 若只认 onlineUrl，它会被判成本地文件损坏——引擎一报错就把它移出队列，
 * 于是整条音乐馆歌单被逐首吃掉并疯狂切歌（与「取址失败」完全是两回事）。
 */
function isNetworkBackedTrack(track: Track | null | undefined): boolean {
  if (!track) return false
  if (track.onlineUrl || track.remoteUrl || /^https?:\/\//i.test(track.path)) return true
  return !!(track.onlineSource || track.onlineId || track.trackRef)
}

/**
 * 播放意图号：点播那一刻自增。
 *
 * 取址（在线曲目按 id 向歌源/脚本换直链）是网络往返，可能几秒；期间用户完全可能
 * 再点另一首。异步回调回到 store 时必须先确认「这仍是最新一次点播」，否则旧曲目的
 * 结果会把新曲目的播放地址与显示信息一起覆盖掉。
 */
let playIntent = 0

/**
 * 点播落地：先把用户点的那首歌设为当前曲目，再谈取址。
 *
 * 这样做的意义是「点谁显示谁」——取址等待期间在线歌曲不再是一片空白：
 * 播放条/详情页立刻显示曲名、歌手、封面，只是进度条不动、主按钮转加载态。
 */
function markPlaying(track: Track, resolving: boolean): void {
  const prev = usePlayerStore.getState().currentTrack
  // 切到另一首歌：旧音频立即停掉。取址要网络往返，若还让上一首继续出声，
  // 就会出现「界面显示新歌、耳朵里是旧歌」的错位
  if (!isNative() && prev && prev.id !== track.id && hasCurrentHowl()) {
    audioStopPlayback()
  }
  usePlayerStore.setState({
    currentTrack: track,
    progress: 0,
    duration: track.duration || 0,
    resolvingTrackId: resolving ? track.id : null,
  })
}

/** 是否已有可直接播放的地址（无需走取址闸门） */
function hasPlayableSrc(track: Track): boolean {
  // 远端媒体库曲目在移动端要先把地址取回来（桌面端有 aurora-remote:// 协议地址，
  // 判据见 lib/storageTrack）。没有这一步，播放器会拿 `webdav:...` 这种不可加载的
  // 坐标去起播，表现为"点了没声音"
  if (needsStorageResolve(track)) return false
  return !!(track.path || track.onlineUrl || track.remoteUrl)
}

/**
 * 取址失败的提示：与页面层同一句文案（此前散在四个页面各自 toast）。
 * store 没有渲染周期，译文在**每次调用时**取（appTranslate），不缓存成模块级常量。
 */
function notifyResolveFailed(track: Track): void {
  console.warn(`[播放] 取址失败，无法播放：${track.title} - ${track.artist}`)
  toast(appTranslate()('runtime.player.resolveFailed'), { type: 'error' })
}

/**
 * 「源给了地址，但这条音频播不出来」的提示。
 *
 * 与取址失败（源根本没给出地址）是两种情形，文案也不同：这里地址是有的，
 * 只是内容不可播放——源把加密封装/试听片段当完整音频返回，客户端拿到的是
 * 一条必然解不出声的流。此前这条通路**完全静默**：在线曲目既不被移出队列
 * （那是对的，见 isNetworkBackedTrack），也没有任何提示，用户看到的就是
 * 「点了没反应 / 这首歌没有资源」。
 *
 * 现在这条通路会先自动换源（见 recoverPlaybackFailure）；只有换不了源
 * （远端媒体库）或最终停下来时才用它说明原因。条目始终不踢出队列。
 *
 * 两条通路都要用**同一句文案**（与「取址失败」文案同理，store 没有渲染周期，
 * 译文每次调用时取）：
 *   - 桌面端 Howler 的 audioEvents.error；
 *   - 移动端原生引擎的 playbackevent `case 'error'`（只改一处会让移动端继续静默）。
 *
 * 已知重复：原生 `case 'prepared'` 的试听片段闸门是同一现象的另一处上报点，
 * 但那里有**实测时长**（`ev.duration`），toast 的 waitFor 是异步的，
 * 与「原生路径提示必须同步可见」冲突；两处并存但不重复弹（一条音频只走其中一条），
 * 且始终走上文这一句文案。
 */
function notifyIncompleteAudio(track: Track): void {
  console.warn(`[播放] 音源未提供完整音频，无法播放：${track.title} - ${track.artist}`)
  toast(appTranslate()('runtime.player.incompleteAudio'), { type: 'error', duration: 6000 })
}

/**
 * 播放失败后能否「换一个乐源再试」。
 *
 * 只对**在线歌源**成立：曲目带源内身份（onlineSource / onlineId / trackRef）或是一条
 * http 直链，失败原因才可能是「这个源没有这首歌 / 只给了提示音」，换源有意义。
 *
 * 三类曲目刻意排除：
 *   - 本地文件：失败是文件没了/坏了，换源无意义，走既有的移出队列；
 *   - 远端媒体库（NAS / WebDAV）：失败多半是盘不可达，换源同样无意义，
 *     且逐首跳过会把整张歌单吃光（见 isNetworkBackedTrack 的注释）；
 *   - 没有任何在线身份的空地址条目：没有线索可以拿去别的源搜索。
 */
function canSwitchSource(track: Track | null | undefined): boolean {
  if (!track) return false
  if (needsStorageResolve(track) || track.remoteUrl) return false
  if (track.path && !/^https?:\/\//i.test(track.path)) return false
  return !!(
    track.onlineSource ||
    track.onlineId ||
    track.trackRef ||
    track.onlineUrl ||
    /^https?:\/\//i.test(track.path)
  )
}

/**
 * 连续「换了源也放不出来」的曲目数，成功起播即清零。
 *
 * 上限是当前队列长度（至少 1）：整条队列都放不出来时走完一圈就停手——
 * 既不给用户一条永动的跳歌队列，也不把失败放大成取址请求风暴。
 */
let consecutivePlaybackFailures = 0

/** 每首歌本次播放已试过、且放不出来的源（换源时逐个排除） */
const failedSourcesByTrack = new Map<string, Set<string>>()

function failedSourcesOf(track: Track): string[] {
  const own = track.trackRef?.sourceId || track.onlineSource
  if (own) {
    const set = failedSourcesByTrack.get(track.id) || new Set<string>()
    set.add(own)
    failedSourcesByTrack.set(track.id, set)
  }
  return Array.from(failedSourcesByTrack.get(track.id) || [])
}

/** 换源结果是不是「真的另一条音频」：同一地址再播一遍等于没换 */
function hasNewAudioSource(prev: Track, next: Track): boolean {
  if (!next.onlineUrl) return false
  if (!prev.onlineUrl) return true
  return next.onlineUrl !== prev.onlineUrl || next.onlineSource !== prev.onlineSource
}

/**
 * 自动跳过：顺序前进一首，**无视单曲循环 / 随机**。
 *
 * 这两种模式按用户意图重复当前曲目或随机抽一首，用在失败兜底上会原地打转
 * （repeat-one 重播坏曲、shuffle 有机会再次抽到刚失败的条目），表现为「一直卡在同一首」。
 * 列表到末尾时按 repeat-all 回到开头，否则停住。
 */
function advanceAfterFailure(): void {
  const state = usePlayerStore.getState()
  if (state.queue.length === 0) return
  let nextIndex = state.currentIndex + 1
  if (nextIndex >= state.queue.length) {
    if (state.repeatMode !== 'all') {
      // 已经是队列末尾：没有下一首可给了，停下并把原因说清楚
      usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
      toast(appTranslate()('runtime.player.allSourcesFailed'), { type: 'error', duration: 6000 })
      return
    }
    nextIndex = 0
  }
  const nextTrack = state.queue[nextIndex]
  if (!nextTrack) return
  if (isNative()) {
    usePlayerStore.setState({ currentIndex: nextIndex, currentTrack: nextTrack, progress: 0 })
    nativeBootstrapPlay(0, true)
    return
  }
  usePlayerStore.setState({ currentIndex: nextIndex })
  void playResolved(nextTrack, state.volume, state.muted)
}

/**
 * 播放失败的统一收口：**先换源重取，仍不行再顺序跳到下一首**。
 *
 * 旧行为是「在线曲目停住 + 提示，等用户自己换源」，与队列播放的预期相反：
 * 用户点的是整张歌单，某一首源里没有/只给了提示音时应当自动绕过，
 * 而不是停在 0:00 让人手动点下一首。
 *
 * 流程：排除刚失败的源 → 按同一套版本/时长闸门在其余源里重取 → 拿到另一条地址就
 * 原位重播；拿不到就跳下一首。整轮队列都失败时停手并提示（上限见
 * consecutivePlaybackFailures）。
 *
 * 本地文件与远端媒体库不走这条：它们的失败不是「源缺歌」，调用方按原语义处理。
 */
async function recoverPlaybackFailure(
  track: Track,
  reason: 'resolve' | 'audio' | 'notice',
  noticeSeconds?: number
): Promise<void> {
  const stopWith = () => {
    usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
    if (reason === 'resolve') notifyResolveFailed(track)
    else if (reason === 'notice') {
      const seconds = Math.max(1, Math.round(noticeSeconds ?? track.duration ?? 0))
      toast(appTranslate()('runtime.player.abnormalAudio', { seconds }), {
        type: 'error',
        duration: 6000,
      })
    } else notifyIncompleteAudio(track)
  }

  // 不是「换源能解决」的失败：保持原语义（本地文件由调用方移出队列 / NAS 停住提示）
  if (!canSwitchSource(track)) {
    stopWith()
    return
  }

  const state = usePlayerStore.getState()
  // 换源本身不受队列长度限制（只有一首也要给它一次换源机会）；
  // 上限只约束「连续跳歌」：一轮队列都放不出来就停手，不再无限跳
  if (consecutivePlaybackFailures >= Math.max(1, state.queue.length)) {
    // 一整轮队列都放不出来：停下来只说一次，不再无限跳
    usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
    console.warn(
      `[播放] 已启用的音源都放不出这首歌，停止自动跳过：${track.title} - ${track.artist}`
    )
    toast(appTranslate()('runtime.player.allSourcesFailed'), { type: 'error', duration: 6000 })
    return
  }

  consecutivePlaybackFailures++
  usePlayerStore.setState({ resolvingTrackId: track.id, isPlaying: false, progress: 0 })
  const excludeSources = failedSourcesOf(track)
  let ready: Track | null = null
  try {
    const { ensurePlayableTrack } = await import('@/services/playlistIO.service')
    ready = await ensurePlayableTrack(track, { excludeSources })
  } catch (err) {
    console.warn('[播放] 换源取址失败:', err)
  }

  // 换源期间用户已切歌：本次结果作废，不改任何播放状态
  const now = usePlayerStore.getState()
  if (now.currentTrack?.id !== track.id) return

  if (ready && hasPlayableSrc(ready) && hasNewAudioSource(track, ready)) {
    // 不在这里清空已失败源：这次换来的地址若首帧就 error，下一轮还要继续往前排除，
    // 否则会在 A/B 两个源之间来回横跳。真正起播后由 audioEvents 的 play 清零。
    usePlayerStore.setState({
      queue: now.queue.map((t) => (t.id === track.id ? ready! : t)),
      currentTrack: ready,
      resolvingTrackId: null,
      progress: 0,
    })
    if (isNative()) {
      nativeBootstrapPlay(0, true)
    } else {
      audioPlayTrack(ready, now.volume, now.muted, true)
    }
    return
  }

  // 换源也拿不到可播地址：顺序跳过，由下一首自己再走一遍取址/失败收口
  usePlayerStore.setState({ resolvingTrackId: null, progress: 0 })
  advanceAfterFailure()
}

/**
 * 播放前的取址闸门：用户点播的曲目可能**还没有播放地址**。
 *
 * 典型场景就是惰性取址的源：搜索只给元信息（曲目带一份定位令牌 trackRef），
 * 地址要在播放时按令牌现取（见平台侧 resolveTrackAudio）；导入歌单 / 最近播放里的
 * 在线曲目在落盘时也剥离了地址。
 * 没有这道闸门，播放器会拿着空地址去加载，表现为「双击了但没声音」，且毫无提示。
 *
 * 判据只看**有没有可播放地址**：此前还额外要求曲目自带 trackRef / onlineSource /
 * onlineId 才放行，于是音乐库的歌单/榜单详情页构造出来的条目（只有歌名与歌手）
 * 被判成「无需取址」直接进播放器，加载必然失败——进度停在 0:00、一声不出，
 * 随后还会被 error 路径当成坏文件逐首踢出队列（见 recoverPlaybackFailure 与 audioEvents 的
 * error 订阅）。带令牌的曲目由 ensurePlayableTrack 内部优先按令牌取址，
 * 无令牌的退化为「歌名 + 歌手」重新搜索，两条路都归它收口。
 *
 * 取址失败不阻断：返回原曲目，交给播放器按原有语义处理（无地址即不播放）。
 */
async function resolveBeforePlay(track: Track): Promise<Track> {
  // 有地址且没有脚本源认领这个平台：无需取址（与 hasResolvableGap 同一份判据，
  // 否则会出现「闸门放行但这里又退出」的错位，表现为脚本偏好永不生效）
  if (hasPlayableSrc(track) && !needsScriptResolve(track)) return track
  try {
    const { ensurePlayableTrack } = await import('@/services/playlistIO.service')
    return (await ensurePlayableTrack(track)) || track
  } catch (err) {
    console.warn('[播放] 按需取址失败:', err)
    return track
  }
}

/**
 * 「本次点播是否无需等待取址」的同步判据。
 *
 * ⚠️ 必须能同步判定：`await resolveBeforePlay(...)` 即便内部立刻返回，也至少要
 * 让出一个 microtask，于是同一 tick 内连点两首时，两边的后续代码都会排在**两个
 * 已解封的 await 回调**里按入队顺序执行 —— 第二首的 markPlaying 会落在第一首的
 * 回调之后，形成「点的是 B，最后显示 A」。有了这个同步分支，有地址的曲目走
 * 全同步路径，调用顺序严格等于用户点击顺序。
 *
 * 判据与 resolveBeforePlay 同一份：本地曲目（path 有值）与已取到地址的在线曲目
 * 都短路，零开销不变；**没有地址的一律视作有待取址**，不再要求自带定位令牌。
 *
 * 例外是「跨源脚本取址」：曲目已有地址、但有脚本源认领了它的平台时，这次播放仍要
 * 先向脚本要直链（用户的配置意图），所以也进取址闸门。判据是同步的（见
 * `lib/scriptSourceResolve`），不破坏上面的点击顺序约定。
 */
function hasResolvableGap(track: Track): boolean {
  return !hasPlayableSrc(track) || needsScriptResolve(track)
}

/** 取址 → 播放（自动续播路径共用）：取址失败就按原样交给播放器，保持既有语义 */
async function playResolved(track: Track, volume: number, muted: boolean, autoplay = true): Promise<void> {
  const intent = ++playIntent
  // 同一道理：显示信息先切到这首歌，取址耗时期间界面不空窗
  markPlaying(track, hasResolvableGap(track))
  // 已有地址：全同步起播（同 playTrack 的同步分支）
  if (!hasResolvableGap(track)) {
    audioPlayTrack(track, volume, muted, autoplay)
    return
  }
  const ready = await resolveBeforePlay(track)
  // 取址期间用户已改点别的歌：本次结果作废
  if (intent !== playIntent) return
  if (ready !== track) {
    const state = usePlayerStore.getState()
    usePlayerStore.setState({ queue: state.queue.map((t) => (t.id === ready.id ? ready : t)) })
    if (state.currentTrack?.id === ready.id) usePlayerStore.setState({ currentTrack: ready })
  }
  // 地址仍未取到：空地址交给播放器会被 error 路径误判成「本地文件损坏」。
  // 交给统一收口——先换源重取，仍不行再顺序跳下一首。
  if (!hasPlayableSrc(ready)) {
    usePlayerStore.setState({ resolvingTrackId: null, isPlaying: false, progress: 0 })
    await recoverPlaybackFailure(track, 'resolve')
    return
  }
  usePlayerStore.setState({ resolvingTrackId: null })
  audioPlayTrack(ready, volume, muted, autoplay)
}

async function restoreOnlineTrack(): Promise<void> {
  const track = usePlayerStore.getState().currentTrack
  if (!track) return
  // 冷启动恢复不占播放意图：在途的旧取址回调不应因为这次恢复而失效
  const intent = playIntent
  /**
   * 从一开始就置「取址中」。
   *
   * 这是冷启动后唯一一条会在用户点播放键**之前**主动取址的路径，此前它全程不置位，
   * 于是 play / togglePlay 里 `if (state.resolvingTrackId) return` 的守卫形同虚设：
   * 用户点一下播放键就落进 `!hasCurrentHowl()` 分支，拿**还没取到地址**的 currentTrack
   * 去建 `new Howl({ src: [''] })` —— howler 必然 loaderror，而空 path / 空 onlineUrl
   * 又让 isNetworkBackedTrack 判成「本地文件损坏」，把这首歌踢出队列并起播下一首，
   * 于是整条队列连环跳。置位后守卫才真正生效。
   */
  usePlayerStore.setState({ resolvingTrackId: track.id })
  /**
   * 取址态收尾：**所有**出口都必须经过它，漏一处 resolvingTrackId 就会永久留在界面上，
   * 守卫从此一直早退——播放键彻底失效，比原 bug 更严重。
   *
   * 只清「自己仍是取址发起者」的那一次：用户中途改点别的歌时 playIntent 已自增，
   * 或 resolvingTrackId 已换成那一首，那一轮的加载态由它自己收尾，这里不能抖掉。
   */
  const finishResolve = () => {
    if (intent !== playIntent) return
    if (usePlayerStore.getState().resolvingTrackId !== track.id) return
    usePlayerStore.setState({ resolvingTrackId: null })
  }

  try {
    if (isNative()) {
      // 移动端：原生引擎可能仍持有有效流并续播中（START_STICKY），先对账；
      // 引擎活跃（snap.index >= 0）则无需重新取址，仅同步 UI
      await reconcileNativePlayback().catch(() => {})
      if (nativeBootstrapped) return
    }

    const st0 = usePlayerStore.getState()
    // 缓存命中（仅桌面端有缓存实现）：跳过搜索取址，直接用缓存协议地址加载
    const cachedSrc = await resolveCachedAudioSrc(track).catch(() => null)
    if (cachedSrc && usePlayerStore.getState().currentTrack?.id === track.id) {
      const playable: Track = { ...track, onlineUrl: cachedSrc }
      usePlayerStore.setState({
        currentTrack: playable,
        queue: st0.queue.map((t) => (t.id === track.id ? playable : t)),
      })
      audioPlayTrack(playable, st0.volume, st0.muted, false)
      const seekPos = st0.progress
      onCurrentTrackLoad(() => {
        audioSeekTo(seekPos)
      })
      return
    }

    // 动态导入：playlistIO → stores(library/playlist) 与 playerStore 静态互引会形成模块级循环依赖
    const { ensurePlayableTrack } = await import('@/services/playlistIO.service')
    const playable = await ensurePlayableTrack(track)
    // 取址失败：清掉取址态后**不**静默了事。用户接着点播放键时会走 play/togglePlay 的
    // 无地址分支重新取址，失败由那次点播的换源/跳过收口给出可读提示；
    // 冷启动这一刻用户还没要求播放，不主动弹提示打扰。
    if (!playable) return
    const st = usePlayerStore.getState()
    // 重新取址是异步的，期间用户可能已切歌或点了新歌：不覆盖用户的当前操作
    if (intent !== playIntent || st.currentTrack?.id !== track.id) return
    // 把取到新地址的曲目回填（队列里同 id 的条目一并更新，避免续播时仍拿旧快照）
    usePlayerStore.setState({
      currentTrack: playable,
      queue: st.queue.map((t) => (t.id === track.id ? playable : t)),
    })
    if (isNative()) {
      // 移动端：队列已带新地址下发，从持久化进度引导但不自动播放
      nativeBootstrapPlay(st.progress, false)
      return
    }
    audioPlayTrack(playable, st.volume, st.muted, false)
    const seekPos = st.progress
    onCurrentTrackLoad(() => {
      audioSeekTo(seekPos)
    })
  } finally {
    finishResolve()
  }
}

// ─── 移动端原生播放引擎桥接 ──────────────────────────────────────
// 锁屏后系统会杀掉 WebView 渲染进程，WebView 内的 HTML5 Audio 会中断且
// 锁屏控件失效，因此移动端音频由原生 MediaPlayer 播放，JS 仅管理状态。
// 普通谓词，不是 React Hook：故意不叫 useXxx，避免被 hooks 规则误判成自定义 Hook
const isNative = () => isNativePlayerAvailable()

/** 原生引擎是否已完成队列引导（服务已启动且队列已下发） */
let nativeBootstrapped = false

/** 进度轮询：原生引擎不主动推 progress，播放中每 500ms 查询一次快照 */
let nativeTicker: ReturnType<typeof setInterval> | null = null
function startNativeTicker() {
  if (nativeTicker || !isNative()) return
  nativeTicker = setInterval(async () => {
    const st = usePlayerStore.getState()
    if (!st.isPlaying) return
    const snap = await nativeGetState()
    if (snap.index >= 0) {
      usePlayerStore.setState({ progress: snap.position, duration: snap.duration || st.duration })
    }
  }, 500)
}
function stopNativeTicker() {
  if (nativeTicker) {
    clearInterval(nativeTicker)
    nativeTicker = null
  }
}

/** 同步队列/循环/随机镜像到原生引擎（不打断当前播放） */
function syncNativeMirror() {
  if (!isNative()) return
  const s = usePlayerStore.getState()
  nativeSyncQueue(toQueueItems(s.queue), s.currentIndex, s.shuffleMode, s.repeatMode)
}

/** 启动原生服务并下发队列开始播放 */
function nativeBootstrapPlay(positionSec: number, autoplay = true) {
  const s = usePlayerStore.getState()
  if (s.queue.length === 0 || s.currentIndex < 0) return
  startNativeService().then((ok) => {
    if (!ok) return
    nativePlayQueue(
      toQueueItems(s.queue),
      s.currentIndex,
      autoplay,
      positionSec,
      s.muted ? 0 : s.volume,
      s.shuffleMode,
      s.repeatMode
    ).then(() => {
      nativeBootstrapped = true
      if (autoplay) startNativeTicker()
    })
  })
}

/**
 * 变速播放是否在本环境真正生效。
 *
 * 桌面端走 Howler（每个 Howl 有独立的 `rate`），移动端走原生 MediaPlayer 桥，
 * 而 `MediaSessionPlugin.kt` 暴露的方法里没有变速通道（start/stop/playQueue/
 * syncQueue/pause/resume/seekTo/setVolume/next/previous/playAt/stopEngine/
 * updateArtwork/getState，逐条核对过）。所以移动端**只有在音频真的跑在
 * WebView 的 HTML5 Audio 上时**才适用，而那种情况并不存在——移动端音频
 * 一律由原生播放。结论：入口按本函数隐藏，不做「点了没反应」的假入口。
 */
export function isPlaybackRateAvailable(): boolean {
  return !isNativePlayerAvailable()
}

// ─── 睡眠定时器 ────────────────────────────────────────────────
/**
 * 睡眠定时器的运行时调度。
 *
 * 语义恒为「到点暂停播放」，不是退出应用：应用留在托盘/后台、队列不丢，
 * 用户第二天点播放即可续上。
 *
 * 三重保险都指向同一件事——**以结束时间戳为准**：
 *   1. 主定时器：单个 setTimeout 睡满剩余时长（不做 1 秒一跳的倒计时）；
 *   2. 可视性回调：渲染进程被冻结期间定时器可能被推迟甚至丢弃（Chromium
 *      对长时间的后台定时器有节流与丢弃策略），回到前台时重算一次，
 *      已过点就当场结算，未过点就把定时器重新对准真实剩余量；
 *   3. UI 侧：倒计时数字由 `sleepRemainingMs` 从时间戳推导（见 lib/sleepTimer），
 *      永远不依赖 interval 的累积步数。
 */
let sleepTimerHandle: ReturnType<typeof setTimeout> | null = null

function clearSleepTimerHandle(): void {
  if (sleepTimerHandle) {
    clearTimeout(sleepTimerHandle)
    sleepTimerHandle = null
  }
}

/** 到点结算：取消定时器 → 暂停播放 → 给一次性提示 */
function fireSleepTimer(): void {
  clearSleepTimerHandle()
  const st = usePlayerStore.getState()
  // 先清时间戳再暂停：暂停会触发 play/pause 事件回同步，若那时时间戳还在，
  // 订阅方可能再排一次，形成重复结算
  if (st.sleepEndsAt === null) return
  usePlayerStore.setState({ sleepEndsAt: null })
  st.pause()
  toast(appTranslate()('player.sleep.fired'), { type: 'info', duration: 5000 })
}

/**
 * 按当前 `sleepEndsAt` 重新排定定时器。
 * 剩余量非正数时立即结算（回到前台发现已过点、或用户刚设了一个已过去的时刻）。
 */
function rescheduleSleepTimer(): void {
  clearSleepTimerHandle()
  const endsAt = usePlayerStore.getState().sleepEndsAt
  if (endsAt === null) return
  const left = sleepRemainingMs(endsAt)
  if (left <= 0) {
    fireSleepTimer()
    return
  }
  // setTimeout 的上限是 2^31-1 毫秒（约 24.8 天），档位最长为 60 分钟，不会溢出；
  // 但一旦有人把档位改成超长值，这里的夹取保证不会因溢出变成「立刻触发」
  const delay = Math.min(left, 2_147_483_647)
  sleepTimerHandle = setTimeout(() => {
    sleepTimerHandle = null
    // 触发时**再对一次表**：定时器可能被节流而晚到，但不应早到；
    // 早到只会出现在系统时钟被回拨这类情形，此时重新排定即可
    if (sleepRemainingMs(usePlayerStore.getState().sleepEndsAt ?? 0) > 0) {
      rescheduleSleepTimer()
      return
    }
    fireSleepTimer()
  }, delay)
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  // 回到前台/窗口重新可见：补齐冻结期间漏掉的结算，并让定时器重新对准真实剩余量
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') rescheduleSleepTimer()
  })
  window.addEventListener('focus', rescheduleSleepTimer)
}

export const usePlayerStore = create<PlayerState>()(
  persist(
    (set, get) => ({
      ...initialState,

      playTrack: async (track) => {
        const intent = ++playIntent
        consecutivePlaybackFailures = 0
        const state = get()
        let index = state.queue.findIndex((t) => t.id === track.id)
        let newQueue = state.queue
        if (index < 0) {
          newQueue = [...state.queue, track]
          index = newQueue.length - 1
        }
        const newHistory =
          state.shuffleMode === 'on'
            ? [...state.shuffleHistory, index]
            : state.shuffleHistory
        // 信息先行：先把这首歌设为当前曲目（此时可能还没有播放地址），
        // 再走取址——取址期间播放条显示的就是用户点的这首歌
        set({ queue: newQueue, currentIndex: index, shuffleHistory: newHistory })
        markPlaying(track, hasResolvableGap(track))
        // 已有地址：全同步路径，同一 tick 连点两首时不会互串（见 hasResolvableGap）
        if (!hasResolvableGap(track)) {
          if (isNative()) {
            set({ currentTrack: track, progress: 0 })
            nativeBootstrapPlay(0, true)
            return
          }
          audioPlayTrack(track, state.volume, state.muted)
          return
        }
        // 取址闸门：在线条目（尤其洛雪脚本源）多数没有现成地址
        const ready = await resolveBeforePlay(track)
        // 期间用户已点别的歌：本次结果作废，不得覆盖新曲目的信息与地址
        if (intent !== playIntent) return
        // 命中的旧条目可能还是无地址的快照：用取到地址的副本替换，避免续播时又空跑
        set({ queue: get().queue.map((t) => (t.id === ready.id ? ready : t)) })
        if (!hasPlayableSrc(ready)) {
          set({ resolvingTrackId: null, isPlaying: false, progress: 0 })
          await recoverPlaybackFailure(track, 'resolve')
          return
        }
        set({ resolvingTrackId: null })
        if (isNative()) {
          set({ currentTrack: ready, progress: 0 })
          nativeBootstrapPlay(0, true)
          return
        }
        audioPlayTrack(ready, state.volume, state.muted)
      },

      playQueue: async (tracks, startIndex = 0) => {
        // 空队列或索引越界时直接返回，避免 audioPlayTrack(undefined) 崩溃
        if (!tracks || tracks.length === 0) return
        const idx = Math.max(0, Math.min(startIndex, tracks.length - 1))
        const intent = ++playIntent
        const start = tracks[idx]
        const newHistory = get().shuffleMode === 'on' && start ? [idx] : []
        // 队列与当前曲目先落地再取址：取址可能有网络往返，期间用户已能看到
        // 队列与「正在播放的是哪一首」（取址结果稍后回填地址）
        set({ queue: tracks, currentIndex: idx, shuffleHistory: newHistory })
        markPlaying(start, hasResolvableGap(start))
        // 已有地址：全同步起播（同 playTrack 的同步分支）
        if (!hasResolvableGap(start)) {
          if (isNative()) {
            set({ currentTrack: start, progress: 0 })
            nativeBootstrapPlay(0, true)
            return
          }
          audioPlayTrack(start, get().volume, get().muted)
          return
        }
        const ready = await resolveBeforePlay(start)
        if (intent !== playIntent) return
        if (ready !== start) {
          set({ queue: get().queue.map((t) => (t.id === ready.id ? ready : t)) })
        }
        if (!hasPlayableSrc(ready)) {
          set({ resolvingTrackId: null, isPlaying: false, progress: 0 })
          await recoverPlaybackFailure(start, 'resolve')
          return
        }
        set({ resolvingTrackId: null })
        if (isNative()) {
          set({ currentTrack: ready, progress: 0 })
          nativeBootstrapPlay(0, true)
          return
        }
        audioPlayTrack(ready, get().volume, get().muted)
      },

      addToQueue: (track) => {
        const { queue } = get()
        if (queue.some((t) => t.id === track.id)) return
        set({ queue: [...queue, track] })
        syncNativeMirror()
        // 空闲时就先取址：切到它时才不会有「等了几秒才开始响」的顿感
        void resolveBeforePlay(track).then((ready) => {
          if (ready === track) return
          const st = get()
          set({ queue: st.queue.map((t) => (t.id === ready.id ? ready : t)) })
        })
      },

      addToPlayNext: (track) => {
        const { queue, currentIndex } = get()
        if (queue.some((t) => t.id === track.id)) return
        const insertAt = currentIndex < 0 ? 0 : currentIndex + 1
        set({ queue: [...queue.slice(0, insertAt), track, ...queue.slice(insertAt)] })
        syncNativeMirror()
        void resolveBeforePlay(track).then((ready) => {
          if (ready === track) return
          const st = get()
          set({ queue: st.queue.map((t) => (t.id === ready.id ? ready : t)) })
        })
      },

      removeFromQueue: (index) => {
        const { queue, currentIndex, resolvingTrackId } = get()
        if (index < 0 || index >= queue.length) return
        const cancelledResolve = queue[index].id === resolvingTrackId
        if (cancelledResolve) {
          // 正在取址的曲目被删：作废这次点播。否则取址回来会把这首歌重新
          // 填回 currentTrack/队列（用户已经明确删掉它了），或残留空地址条目
          playIntent++
        }
        const newQueue = queue.filter((_, i) => i !== index)
        let newCurrentIndex = currentIndex
        if (index < currentIndex) {
          newCurrentIndex = currentIndex - 1
        } else if (index === currentIndex) {
          // 删除当前播放的曲目，跳到下一首
          if (newQueue.length === 0) {
            newCurrentIndex = -1
          } else {
            newCurrentIndex = Math.min(currentIndex, newQueue.length - 1)
            if (isNative()) {
              // 队列变化较大（当前曲目被删），重新下发队列并从接续位置播放
              set({ queue: newQueue, currentIndex: newCurrentIndex, currentTrack: newQueue[newCurrentIndex], progress: 0 })
              nativeBootstrapPlay(0, true)
              return
            }
            const nextTrack = newQueue[newCurrentIndex]
            audioPlayTrack(nextTrack, get().volume, get().muted)
          }
        }
        set({
          queue: newQueue,
          currentIndex: newCurrentIndex,
          // 队列删空、或删的正是取址中那首：加载指示不能留在界面上
          ...(newCurrentIndex < 0 || cancelledResolve ? { resolvingTrackId: null } : {}),
        })
        syncNativeMirror()
      },

      clearQueue: () => {
        // 取消在途取址意图：清空后旧取址回调不得再落地任何播放状态
        playIntent++
        consecutivePlaybackFailures = 0
        failedSourcesByTrack.clear()
        if (isNative()) {
          nativeStopEngine()
          stopNativeService()
          stopNativeTicker()
          nativeBootstrapped = false
          set({ queue: [], currentIndex: -1, currentTrack: null, isPlaying: false, progress: 0, resolvingTrackId: null })
          return
        }
        audioStopPlayback()
        set({ queue: [], currentIndex: -1, currentTrack: null, isPlaying: false, progress: 0, resolvingTrackId: null })
      },

      togglePlay: () => {
        const state = get()
        if (!state.currentTrack) return
        if (isNative()) {
          if (!nativeBootstrapped) {
            // 引擎未引导（如 app 冷启动恢复）：下发队列从当前进度续播
            set({ isPlaying: true })
            nativeBootstrapPlay(state.progress, true)
            return
          }
          // 取址在途时原生引擎仍在播上一首，暂停/续播要照常生效（不能早退）
          if (state.isPlaying) nativePause()
          else nativeResume()
          return
        }
        // 取址在途中用户点了播放键：此时没有 Howl 可操作，拿 currentTrack 去建
        // 播放器只会得到空地址的必然失败（连点还会把加载指示抖掉）。
        // 真取到地址后 playTrack 自己会起播，这里只需忽略这次点击
        if (state.resolvingTrackId) return
        // ⚠️ 取址**已结束但没拿到地址**（失败/取消）时，绝不能走下面的重建分支：
        // 拿空地址去 audioPlayTrack 会建出 src 为空串的 Howl，howler 必然 loaderror
        // （No codec support for selected audio sources），而空 path / 空 onlineUrl
        // 又让 isNetworkBackedTrack 判成「本地文件损坏」，error 订阅随即把这首歌移出
        // 队列并起播下一首 —— 整条队列被逐首吃空。上报的「冷启动后点播放键没反应、
        // 随后疯狂跳下一首」正是这条（原 bug 只堵了「取址在途」，这一半一直敞着）。
        //
        // 此刻用户点播放是**明确要求播放**：改走 playResolved 重新取址，失败时
        // 由 recoverPlaybackFailure 换源或跳过，绝不把空地址交给播放器。
        if (!hasPlayableSrc(state.currentTrack)) {
          void playResolved(state.currentTrack, state.volume, state.muted, true)
          return
        }
        // 如果 currentHowl 已被清理(如应用从后台恢复/StrictMode cleanup 后),
        // 重建 Howl 并从保存的进度续播,而不是静默失败
        if (!hasCurrentHowl()) {
          audioPlayTrack(state.currentTrack, state.volume, state.muted, false)
          const seekPos = state.progress
          onCurrentTrackLoad(() => audioSeekTo(seekPos))
          return
        }
        audioTogglePlayPause(state.isPlaying)
      },

      play: () => {
        const state = get()
        if (!state.currentTrack) return
        if (isNative()) {
          if (!nativeBootstrapped) {
            nativeBootstrapPlay(state.progress, true)
          } else {
            nativeResume()
          }
          return
        }
        // 同 togglePlay：取址在途时没有可播放的音频，忽略点击等取址结果
        if (state.resolvingTrackId) return
        // ⚠️ 同 togglePlay：取址结束但没拿到地址时，空地址交给播放器会被 error 路径
        // 当成「本地文件损坏」逐首吃掉队列。用户此刻明确要求播放，改走取址。
        if (!hasPlayableSrc(state.currentTrack)) {
          void playResolved(state.currentTrack, state.volume, state.muted, true)
          return
        }
        if (!hasCurrentHowl()) {
          audioPlayTrack(state.currentTrack, state.volume, state.muted, false)
          const seekPos = state.progress
          onCurrentTrackLoad(() => audioSeekTo(seekPos))
          return
        }
        if (!state.isPlaying) audioResumePlayback()
      },

      pause: () => {
        if (isNative()) {
          if (get().isPlaying) nativePause()
          return
        }
        if (get().isPlaying) audioPausePlayback()
      },

      next: () => {
        const state = get()
        if (state.queue.length === 0) return
        consecutivePlaybackFailures = 0
        if (isNative()) {
          syncNativeMirror()
          nativeNext()
          return
        }

        if (state.repeatMode === 'one') {
          audioSeekTo(0)
          void playResolved(state.currentTrack!, state.volume, state.muted)
          return
        }

        let nextIndex: number
        if (state.shuffleMode === 'on') {
          if (state.queue.length === 1) {
            nextIndex = state.currentIndex
          } else {
            const candidates = state.queue
              .map((_, i) => i)
              .filter((i) => i !== state.currentIndex)
            nextIndex = candidates[Math.floor(Math.random() * candidates.length)]
          }
          const newHistory = [...state.shuffleHistory, nextIndex].slice(-100)
          const nextTrack = state.queue[nextIndex]
          set({ currentIndex: nextIndex, shuffleHistory: newHistory })
          void playResolved(nextTrack, state.volume, state.muted)
          return
        }

        nextIndex = state.currentIndex + 1
        if (nextIndex >= state.queue.length) {
          if (state.repeatMode === 'all') {
            nextIndex = 0
          } else {
            set({ isPlaying: false, progress: 0 })
            return
          }
        }

        const nextTrack = state.queue[nextIndex]
        set({ currentIndex: nextIndex })
        void playResolved(nextTrack, state.volume, state.muted)
      },

      previous: () => {
        const state = get()
        if (state.queue.length === 0) return
        consecutivePlaybackFailures = 0
        if (isNative()) {
          syncNativeMirror()
          nativePrevious()
          return
        }

        if (state.progress > 3) {
          audioSeekTo(0)
          return
        }

        /**
         * 随机模式的回退：历史里有**更早的一条**就回退到它（真正的「上一首随机曲目」），
         * 否则退回顺序上一首。
         *
         * ⚠️ 此前「历史里没有更早的一条」时是 `audioSeekTo(0)` 后 return —— 命令被吃掉。
         * 而历史只有一条正是**点某一首起播**的常态（`playQueue(tracks, i)` 把历史初始化成
         * `[i]`），于是「点歌单第 N 首 → 按上一曲」只把当前曲回到开头，用户读作
         * 「上一曲无法播放 / 按了没反应」（用户机器上的持久化状态实测即
         * `shuffleMode:"on" / currentIndex:3 / shuffleHistory:[3]`）。
         *
         * 判据同时要求历史末项**就是当前曲目**：`setCurrentIndex`（队列面板点行）与原生
         * `playAt` 都会改索引而不动历史，历史陈旧时末项指向别的曲目，按它就是随机跳曲。
         * 回退后把历史重开在回退位置上，于是连续按上一曲继续往前走（见 previousTrack.test.ts）。
         */
        let prevIndex: number
        if (state.shuffleMode === 'on' && state.shuffleHistory.length >= 2 && state.shuffleHistory[state.shuffleHistory.length - 1] === state.currentIndex) {
          const history = [...state.shuffleHistory]
          history.pop()
          prevIndex = history[history.length - 1]
          set({ shuffleHistory: history })
        } else {
          prevIndex = state.currentIndex - 1
          if (prevIndex < 0) prevIndex = state.queue.length - 1
          if (state.shuffleMode === 'on') set({ shuffleHistory: [prevIndex] })
        }

        const prevTrack = state.queue[prevIndex]
        set({ currentIndex: prevIndex })
        void playResolved(prevTrack, state.volume, state.muted)
      },

      seekTo: (seconds) => {
        if (isNative()) {
          nativeSeekTo(seconds)
          set({ progress: seconds })
          return
        }
        audioSeekTo(seconds)
      },

      setVolume: (volume) => {
        const newMuted = volume === 0
        set({ volume, muted: newMuted })
        if (isNative()) {
          nativeSetVolume(newMuted ? 0 : volume)
          return
        }
        audioSetVolume(volume)
        if (newMuted) audioSetMuted(true, volume)
      },

      toggleMute: () => {
        const { muted, volume } = get()
        const newMuted = !muted
        set({ muted: newMuted })
        if (isNative()) {
          nativeSetVolume(newMuted ? 0 : volume)
          return
        }
        audioSetMuted(newMuted, volume)
        if (!newMuted) audioSetVolume(volume)
      },

      setPlaybackRate: (rate) => {
        const normalized = normalizePlaybackRate(rate)
        set({ playbackRate: normalized })
        // 移动端原生引擎没有变速通道：这里只在桌面端真正下发给播放器。
        // UI 侧入口由 isPlaybackRateAvailable() 隐藏，所以移动端不会走到这里，
        // 但状态仍被记录（持久化），迁移到桌面端时立即生效
        if (!isNative()) audioSetPlaybackRate(normalized)
      },

      setSleepTimer: (minutes) => {
        if (minutes === null) {
          // 取消：清时间戳 + 停掉在跑的定时器，不弹提示（用户主动关的）
          clearSleepTimerHandle()
          set({ sleepEndsAt: null })
          return
        }
        // 非正数视为取消：语义上「0 分钟后暂停」没有意义，且会让定时器立刻触发
        if (!Number.isFinite(minutes) || minutes <= 0) {
          clearSleepTimerHandle()
          set({ sleepEndsAt: null })
          return
        }
        set({ sleepEndsAt: sleepEndsAtFromNow(minutes) })
        rescheduleSleepTimer()
      },

      cancelSleepTimer: () => {
        clearSleepTimerHandle()
        set({ sleepEndsAt: null })
      },

      toggleShuffle: () => {
        const { shuffleMode, currentIndex } = get()
        const newMode: ShuffleMode = shuffleMode === 'off' ? 'on' : 'off'
        const newHistory =
          newMode === 'on' && currentIndex >= 0
            ? [currentIndex]
            : []
        set({ shuffleMode: newMode, shuffleHistory: newHistory })
        syncNativeMirror()
      },

      cycleRepeat: () => {
        const { repeatMode } = get()
        const modes: RepeatMode[] = ['off', 'all', 'one']
        const nextIdx = (modes.indexOf(repeatMode) + 1) % modes.length
        set({ repeatMode: modes[nextIdx] })
        syncNativeMirror()
      },

      cyclePlayMode: () => {
        const { shuffleMode, repeatMode, currentIndex } = get()
        // shuffle → repeat all → repeat one → shuffle
        if (shuffleMode === 'on') {
          set({ shuffleMode: 'off', shuffleHistory: [], repeatMode: 'all' })
        } else if (repeatMode === 'all') {
          set({ repeatMode: 'one' })
        } else {
          set({ repeatMode: 'off', shuffleMode: 'on', shuffleHistory: currentIndex >= 0 ? [currentIndex] : [] })
        }
        syncNativeMirror()
      },

      setCurrentIndex: (index) => {
        const { queue } = get()
        consecutivePlaybackFailures = 0
        if (index >= 0 && index < queue.length) {
          set({ currentIndex: index, currentTrack: queue[index], progress: 0 })
          if (isNative()) {
            nativePlayAt(index)
          }
        }
      },

      setIsPlaying: (playing) => set({ isPlaying: playing }),
      setProgress: (progress) => set({ progress }),
      setDuration: (duration) => set({ duration }),

      reset: () => {
        set(initialState)
      },

      restorePlayback: () => {
        const state = get()
        if (!state.currentTrack || state.currentIndex < 0) return
        // 在线曲目的播放地址（onlineUrl）已在持久化时剥离（歌源直链会过期）；
        // 远端媒体库曲目的 remoteUrl 与本地曲目的 path 会被保留，可直接恢复。
        // 在线曲目需要按元信息重新搜索取址后才能恢复。
        //
        // ⚠️ 取址态由 restoreOnlineTrack 自己全程持有（进入即置 resolvingTrackId、
        // 所有出口在 finally 里清）：冷启动这一刻取址还没开始，这里不能提前清，
        // 否则「还没取到地址就点播放键」的空地址 Howl 通路又会被打开（见该函数注释）。
        const src = state.currentTrack.onlineUrl || state.currentTrack.remoteUrl || state.currentTrack.path
        if (!src) {
          // 收尾（清取址态）在 restoreOnlineTrack 的 finally 里，这里只接住异常：
          // 它是 void 掉的后台任务，抛出会变成启动期无人处理的 rejection
          void restoreOnlineTrack().catch((err) => {
            console.warn('[播放] 冷启动恢复取址失败:', err)
          })
          return
        }
        if (isNative()) {
          // 移动端原生引擎：进程被杀后服务可能已由 START_STICKY 自动续播，
          // 先与原生快照对账（若引擎在播则直接同步 UI），否则仅恢复元数据，
          // 用户点播放时 togglePlay 检测到 nativeBootstrapped=false 会从持久化进度续播
          reconcileNativePlayback().catch(() => {})
          return
        }
        // 加载音频但不自动播放（需要用户交互才能播放）
        audioPlayTrack(state.currentTrack, state.volume, state.muted, false)
        // 等 Howl 的 onload 事件触发后再 seek,避免固定延迟导致 seek 失败
        const seekPos = state.progress
        onCurrentTrackLoad(() => {
          audioSeekTo(seekPos)
        })
      },
    }),
    {
      name: 'aurora-player-state',
      /**
       * 水合完成后把持久化的速率推给音频层。
       *
       * audio.service 里的 `currentRate` 是模块级镜像（它不能反向 import 本 store，
       * 否则形成循环依赖），冷启动时它必然是 1。水合是本进程里第一个知道
       * 「用户上次是 1.25×」的时刻，必须在这里镜像过去，否则第一首歌会以原速起播，
       * 直到用户手动再选一次档位才纠正。
       *
       * 此刻还没有 Howl 实例（冷启动尚未播放），所以这次调用只落镜像；
       * 真正的应用发生在 startHowl 的 onload（见 audio.service）。
       */
      onRehydrateStorage: () => (state) => {
        if (state && typeof state.playbackRate === 'number') {
          audioSetPlaybackRate(state.playbackRate)
        }
      },
      partialize: (state) => ({
        volume: state.volume,
        muted: state.muted,
        repeatMode: state.repeatMode,
        shuffleMode: state.shuffleMode,
        // 在线播放地址（onlineUrl）有效期通常只有几十分钟，持久化后恢复必然失效，
        // 故剥离；恢复时由 restoreOnlineTrack 按元信息重新搜索取址（见 restorePlayback）
        currentTrack: stripOnlineUrl(state.currentTrack),
        queue: state.queue.map(stripOnlineUrl),
        currentIndex: state.currentIndex,
        progress: state.progress,
        duration: state.duration,
        shuffleHistory: state.shuffleHistory,
        // 变速是跨会话成立的收听偏好（听播客的用户每次都要 1.25×），故持久化。
        // 睡眠定时器**刻意不在这里**：它是「本次会话内 N 分钟后暂停」的意图，
        // 跨重启保留会在第二天开机时打断用户，重启即失效才是合理语义
        // （见 PlayerState.sleepEndsAt 的注释）。
        playbackRate: state.playbackRate,
      }),
    }
  )
)

// 订阅音频事件，更新播放状态 — 在模块加载时初始化
audioEvents.on('play', ({ track }) => {
  // 真的出声了才算「队列还能走」：连续失败计数在这里清零，
  // 否则一次失败后剩下的整轮播放都无法再自动换源/跳过
  consecutivePlaybackFailures = 0
  if (track) failedSourcesByTrack.delete(track.id)
  usePlayerStore.setState({ isPlaying: true })
})

audioEvents.on('pause', () => {
  usePlayerStore.setState({ isPlaying: false })
})

audioEvents.on('stop', () => {
  usePlayerStore.setState({ isPlaying: false, progress: 0 })
})

audioEvents.on('end', () => {
  usePlayerStore.getState().next()
})

audioEvents.on('progress', ({ currentTime }) => {
  usePlayerStore.setState({ progress: currentTime })
})

audioEvents.on('duration', ({ duration }) => {
  usePlayerStore.setState({ duration })
})

audioEvents.on('trackChange', ({ track }) => {
  // 只在「播的就是当前点播的那首」时回填：取址期间用户可能已切歌，
  // 旧曲目的 Howl 建好后触发的事件不得把新曲目的显示信息顶掉
  const { currentTrack } = usePlayerStore.getState()
  if (currentTrack && currentTrack.id !== track.id) return
  usePlayerStore.setState({ currentTrack: track, duration: 0, progress: 0, resolvingTrackId: null })
})

/** 是否为「上源返回提示音 / 试听片段」标记（由 audio.service 的时长闸门发出） */
function isShortStreamError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === 'shortStream'
}

// 本地文件加载失败（文件被删除/移动/损坏）时自动跳过；在线曲目先换源重取、仍不行再顺序跳下一首
// （远端媒体库例外：失败多半是盘不可达，停住提示，不做逐首跳过）
audioEvents.on('error', ({ error, trackId }) => {
  const state = usePlayerStore.getState()
  const { currentTrack, queue, currentIndex } = state
  if (!currentTrack) return
  // 出错的是已经被切走的那一首（Howl 的失败回调可能晚到）：什么都不做。
  // 否则会拿「当前曲目」去判定，把用户刚点的新歌当成坏文件删掉
  if (trackId && currentTrack.id !== trackId) return
  // 上源给的是版权提示音 / 试听片段（时长只有几秒）：停住并如实说明原因。
  // 不能按「文件损坏」处理——把这条踢出队列解决不了问题，同源再取一次还是它；
  // 也不能照播，那正是用户看到的「放了两秒就没了、像是这首歌不能播」。
  if (isShortStreamError(error)) {
    const seconds = Math.max(1, Math.round(Number((error as { actual?: number }).actual) || 0))
    usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
    // 试听片段/版权提示音 = 这个源没有完整音频：先换源，换不到再下一首
    void recoverPlaybackFailure(currentTrack, 'notice', seconds)
    return
  }
  if (isNetworkBackedTrack(currentTrack)) {
    // 在线曲目不出声**不是**「本地文件损坏」，不踢出队列：
    // 地址是源给的，只是这条音频不可播放（加密封装、试听片段，或服务端判定后
    // 客户端仍拿到的旧直链）。先排除这个源换源重取，其余源也没有才跳过。
    // 走到这里已确认出错的就是当前曲目（上面的 trackId 守卫）。
    usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
    void recoverPlaybackFailure(currentTrack, 'audio')
    return
  }
  if (queue.length <= 1) {
    state.clearQueue()
    return
  }
  state.removeFromQueue(currentIndex)
})

// ─── 原生播放引擎事件回同步 ────────────────────────────────────
// 锁屏/后台期间锁屏控件由原生 MediaSession 直接操作引擎，JS 被冻结收不到
// 回调；解冻后通过 playbackevent 把状态差异同步回 UI（含补登播放统计）。
function emitPlayStats(track: Track) {
  audioEvents.emit('playStatsUpdate', {
    trackId: track.id,
    lastPlayedAt: Date.now(),
    playCount: (track.playCount || 0) + 1,
    track,
  })
}

let lastStatsEmittedAt = 0

/** 队列变更（addToQueue/removeFromQueue/toggleShuffle/cycleRepeat）后镜像到原生引擎 */
export function syncNativeQueueMirror() {
  syncNativeMirror()
}

/** 清空队列/停止播放后同步停掉原生引擎与前台服务 */
export function stopNativePlayback() {
  nativeStopEngine()
  void stopNativeService()
  stopNativeTicker()
  nativeBootstrapped = false
}

/**
 * 与原生引擎对账：锁屏/后台期间 WebView 被冻结（甚至进程被杀后 WebView 重建，
 * 此时模块级 nativeBootstrapped 已重置为 false），playbackevent 无法送达 JS。
 * 回到前台/启动恢复时主动查询原生快照，把曲目索引/进度/播放状态同步回 UI。
 * 不能用 nativeBootstrapped 做门控——WebView 重建后它必然为 false。
 */
export async function reconcileNativePlayback() {
  if (!isNativePlayerAvailable()) return
  const snap = await nativeGetState()
  if (snap.index < 0) return
  const st = usePlayerStore.getState()
  const updates: Partial<PlayerState> = { isPlaying: snap.isPlaying, progress: snap.position }
  if (snap.index !== st.currentIndex) {
    const track = st.queue[snap.index]
    if (track) {
      updates.currentIndex = snap.index
      updates.currentTrack = track
      updates.duration = 0
    }
  }
  if (snap.duration) updates.duration = snap.duration
  usePlayerStore.setState(updates)
  // 引擎活跃说明服务已在运行：补上引导标记，后续控制走原生路径
  nativeBootstrapped = true
  if (snap.isPlaying) startNativeTicker()
  else stopNativeTicker()
}

/**
 * 原生引擎播到「还没有播放地址」的在线曲目时的补课：取址 → 原位重播。
 *
 * 移动端是惰性取址（队列下发的只是元信息，地址要到播到它时才按 id 现取），而原生
 * 引擎只认现成地址。此前引擎拿空地址建播放器失败，被上报成 `error` 并按「本地文件
 * 损坏」移出队列，整条歌单被逐首吃掉——本函数就是那条缺失的回路。
 *
 * 重播走 nativeBootstrapPlay（= 一次 await 过的 playQueue）：JS 队列是已取地址的
 * 唯一真相源，整条重下即顺带把其它已取好的地址一起镜像过去；用「syncQueue + playAt」
 * 两次独立调用会因到达顺序不确定而出现「镜像还没落地、引擎已按空地址重建播放器」，
 * 于是同一首被反复判成无地址。
 */
let resolvingNativeIndex = -1
async function resolveUnresolvedNativeTrack(index: number): Promise<void> {
  const st = usePlayerStore.getState()
  if (index < 0 || index >= st.queue.length) return
  // 同一条重复上报（引擎可能在校验后再次走到同一位置）只处理一次，避免取址风暴
  if (resolvingNativeIndex === index) return
  const track = st.queue[index]
  if (!track || hasPlayableSrc(track)) return
  resolvingNativeIndex = index
  usePlayerStore.setState({ resolvingTrackId: track.id, isPlaying: false, progress: 0 })
  try {
    const ready = await resolveBeforePlay(track)
    const now = usePlayerStore.getState()
    // 取址期间用户已切歌/删曲：本次结果作废（不改状态，也不回放）
    if (now.queue[index]?.id !== track.id) return
    if (ready !== track) {
      usePlayerStore.setState({
        queue: now.queue.map((t) => (t.id === ready.id ? ready : t)),
        currentTrack: ready,
      })
    }
    if (!hasPlayableSrc(ready)) {
      // 取址失败：先换源重取，其余源也没有就顺序跳下一首（与桌面端同一收口）
      usePlayerStore.setState({ resolvingTrackId: null, isPlaying: false, progress: 0 })
      await recoverPlaybackFailure(track, 'resolve')
      return
    }
    usePlayerStore.setState({ resolvingTrackId: null })
    if (isNative()) {
      usePlayerStore.setState({ currentIndex: index, progress: 0 })
      nativeBootstrapPlay(0, true)
    }
  } catch (err) {
    usePlayerStore.setState({ resolvingTrackId: null, isPlaying: false })
    console.warn('[播放] 原生队列取址失败:', err)
  } finally {
    resolvingNativeIndex = -1
  }
}

if (isNativePlayerAvailable()) {
  void onPlaybackEvent((ev) => {
    const state = usePlayerStore.getState()
    switch (ev.type) {
      case 'play': {
        // 补登播放统计（原生路径不经过 audio.service 的 onplay）；500ms 内去重
        const track = state.queue[state.currentIndex]
        const now = Date.now()
        if (track && now - lastStatsEmittedAt > 500) {
          lastStatsEmittedAt = now
          emitPlayStats(track)
        }
        consecutivePlaybackFailures = 0
        if (track) failedSourcesByTrack.delete(track.id)
        usePlayerStore.setState({ isPlaying: true })
        startNativeTicker()
        break
      }
      case 'pause':
        usePlayerStore.setState({ isPlaying: false })
        if (typeof ev.position === 'number') {
          usePlayerStore.setState({ progress: ev.position })
        }
        break
      case 'prepared':
        if (typeof ev.duration === 'number') {
          usePlayerStore.setState({ duration: ev.duration })
        }
        // 提示音闸门（移动端原生路径）。
        // 桌面端在 Howler 的 onload 里拦「上源只给了几秒版权提示音」，移动端此前
        // 完全没有这道判定：一条 3 秒提示音会被正常播完，ended 触发自动下一首，
        // 整条队列以每首约 3 秒的节奏跳空——正是「有进度、没声音、疯狂切歌」。
        // 这里同样停住并如实说明，且**不**把该曲移出队列（取址失败不是文件损坏）。
        if (isNative() && typeof ev.duration === 'number') {
          const cur = usePlayerStore.getState()
          const track = cur.queue[cur.currentIndex]
          if (track && shouldTreatAsNoticeClip(track, ev.duration, isNetworkBackedTrack(track))) {
            nativePause()
            usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
            // 试听片段 = 这个源没有完整音频：先换源，换不到再下一首
            void recoverPlaybackFailure(track, 'notice', ev.duration)
          }
        }
        break
      case 'indexChanged': {
        const idx = ev.index
        const track = typeof idx === 'number' ? state.queue[idx] : undefined
        if (track && idx !== state.currentIndex) {
          usePlayerStore.setState({
            currentIndex: idx!,
            currentTrack: track,
            progress: 0,
            duration: 0,
          })
        }
        break
      }
      case 'seeked':
        if (typeof ev.position === 'number') {
          usePlayerStore.setState({ progress: ev.position })
        }
        break
      case 'endedAll':
        stopNativeTicker()
        nativeBootstrapped = false
        usePlayerStore.setState({ isPlaying: false, progress: 0 })
        break
      case 'stopped':
        stopNativeTicker()
        usePlayerStore.setState({ isPlaying: false, progress: 0 })
        break
      case 'unresolved': {
        // 原生引擎播到一条还没有地址的在线曲目（惰性取址）：取址后原位重播。
        // 这是「疯狂切下一首」的正解——此前引擎拿空地址建播放器失败，
        // 被下面的 error 分支按「本地文件损坏」逐首移出队列。
        void resolveUnresolvedNativeTrack(typeof ev.index === 'number' ? ev.index : state.currentIndex)
        break
      }
      case 'error': {
        // 与 Howler 错误路径同一收口：本地文件出错按原语义移出队列；
        // 在线曲目先换源重取，其余源也没有才顺序跳下一首。
        // ⚠️ 两条路径必须同源，只改一处会让移动端继续「点了没反应」
        const track = state.queue[state.currentIndex]
        if (!track) break
        if (isNetworkBackedTrack(track)) {
          usePlayerStore.setState({ isPlaying: false, progress: 0, resolvingTrackId: null })
          void recoverPlaybackFailure(track, 'audio')
          break
        }
        if (state.queue.length <= 1) {
          state.clearQueue()
        } else {
          state.removeFromQueue(state.currentIndex)
        }
        break
      }
    }
  })
}
