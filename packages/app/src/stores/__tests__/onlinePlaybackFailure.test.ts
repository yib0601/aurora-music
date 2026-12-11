/**
 * 在线曲目放不出来时的收口：**先换源重取，仍不行再顺序跳下一首**
 *
 * 上报现象：某一首在线歌曲（周杰伦《发如雪》）停在 0:00，既不播也不动，
 * 用户只能自己点下一首；换一个乐源可能就能放。
 *
 * 旧行为是「在线曲目停住 + 提示，等用户手动换源」，与「点的是整张歌单」的预期相反。
 * 本文件钉住新契约：
 *   - 在线曲目加载失败 → 排除刚失败的源、在其余源里重取；拿到另一条地址就原位重播
 *   - 其余源也没有 → 顺序跳到下一首（不受 repeat-one / shuffle 影响）
 *   - 每首的换源都带 excludeSources，绝不把同一条播不出来的地址再试一次
 *   - 整轮队列都失败有上限，不会无限跳歌
 *   - 本地文件 / 远端媒体库（NAS）保持原语义：不换源、不自动跳
 *
 * 运行：cd packages/app && npx vitest run src/stores/__tests__/onlinePlaybackFailure.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  audio: [] as any[],
  toasts: [] as any[],
  resolveCalls: [] as string[],
  resolveOptions: [] as any[],
  /** 置 false 时 ensurePlayableTrack 返回 null（其余源也没有这首歌） */
  resolveOk: true,
  /** 前 N 次取址返回 null，用于「首次失败、换源成功」的样本 */
  failFirst: 0,
}))

vi.mock('@/services/audio.service', () => ({
  playTrack: (track: any) => h.audio.push(track),
  togglePlayPause: () => {},
  setVolume: () => {},
  seekTo: () => {},
  setMuted: () => {},
  stopPlayback: () => {},
  onCurrentTrackLoad: () => {},
  hasCurrentHowl: () => false,
  pausePlayback: () => {},
  resumePlayback: () => {},
}))

vi.mock('@/services/audioCache.service', () => ({
  resolveCachedAudioSrc: async () => null,
  configureAudioCache: () => {},
}))

// 走渲染层 Howler 路径（web / 桌面），原生路径单独在 nativeUnresolved.test.ts 覆盖
vi.mock('@/services/mediaSession', () => ({
  isNativePlayerAvailable: () => false,
  startNativeService: async () => false,
  stopNativeService: async () => {},
  toQueueItems: (q: any[]) => q,
  nativePlayQueue: async () => {},
  nativeSyncQueue: () => {},
  nativePause: () => {},
  nativeResume: () => {},
  nativeSeekTo: () => {},
  nativeSetVolume: () => {},
  nativeNext: () => {},
  nativePrevious: () => {},
  nativePlayAt: () => {},
  nativeStopEngine: () => {},
  nativeGetState: async () => ({ index: -1, position: 0, duration: 0 }),
  onPlaybackEvent: () => () => {},
}))

vi.mock('@/components/common/Toast', () => ({
  toast: (msg: any, opts: any) => {
    h.toasts.push({ msg, opts })
    return 1
  },
}))

vi.mock('@/services/playlistIO.service', () => ({
  ensurePlayableTrack: async (t: any, opts?: any) => {
    h.resolveCalls.push(t.id)
    h.resolveOptions.push(opts)
    if (h.failFirst > 0) {
      h.failFirst--
      return null
    }
    if (!h.resolveOk) return null
    // 另一条源给出的地址（源 id 也不同）：这是「换源成功」的最小样本
    return {
      ...t,
      onlineUrl: `https://other.invalid/${t.id}.mp3`,
      onlineSource: 'src-2',
      onlineSourceName: '其它源',
    }
  },
}))

function makeStorageStub() {
  const map = new Map<string, string>()
  return {
    map,
    impl: {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      get length() {
        return map.size
      },
    },
  }
}
const storage = makeStorageStub()
vi.stubGlobal('localStorage', storage.impl)

const { usePlayerStore } = await import('@/stores/playerStore')
const { audioEvents } = await import('@/services/audioEvents')

/** 在线曲目：已有直链（播放中），加载失败即「这个源给的音频不可播放」 */
const onlineRow = (i: number, extra: Record<string, unknown> = {}) => ({
  id: `on-${i}`,
  path: '',
  title: `在线曲目 ${i}`,
  artist: '某歌手',
  album: '',
  duration: 256,
  addedAt: 0,
  playCount: 0,
  liked: false,
  onlineSource: 'src-1',
  onlineId: `mid-${i}`,
  onlineUrl: 'https://example.invalid/audio.mp3',
  ...extra,
})

/** 远端媒体库曲目（NAS / WebDAV）：有协议地址，失败多半是盘不可达 */
const remoteRow = (i: number) => ({
  id: `nas-${i}`,
  path: '/music/nas-${i}.flac',
  remoteUrl: `aurora-remote://nas-1/music/nas-${i}.flac`,
  sourceId: 'nas-1',
  title: `远端曲目 ${i}`,
  artist: '某歌手',
  album: '',
  duration: 200,
  addedAt: 0,
  playCount: 0,
  liked: false,
})

/** 本地曲目：path 有值、无在线身份 */
const localRow = (i: number) => ({
  id: `local-${i}`,
  path: `Music/local-${i}.flac`,
  title: `本地曲目 ${i}`,
  artist: '某歌手',
  album: '',
  duration: 200,
  addedAt: 0,
  playCount: 0,
  liked: false,
})

/** 未取址在线条目：无 path / onlineUrl / remoteUrl，走取址闸门 */
const unresolved = (i: number) => ({
  ...onlineRow(i),
  onlineUrl: undefined,
})

const toastText = (i = 0) => String(h.toasts[i].msg)

/** 失败收口是异步的（换源要 await 取址），等微任务落完 */
const flush = async () => {
  // 动态 import（playlistIO）会跨一个任务轮次，纯微任务刷不干净
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  storage.map.clear()
  h.audio.length = 0
  h.toasts.length = 0
  h.resolveCalls.length = 0
  h.resolveOptions.length = 0
  h.resolveOk = true
  h.failFirst = 0
  // 连续失败计数与换源记忆是模块级的：用 clearQueue 归零，避免用例间串味
  usePlayerStore.getState().clearQueue()
  usePlayerStore.setState({
    queue: [],
    currentIndex: -1,
    currentTrack: null,
    isPlaying: false,
    progress: 0,
    resolvingTrackId: null,
    repeatMode: 'off',
    shuffleMode: 'on',
  })
})

describe('在线曲目放不出来：换源优先', () => {
  it('换源拿到另一条地址 → 原位重播，不跳歌、不踢队列，且排除刚失败的源', async () => {
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true, progress: 12 })

    audioEvents.emit('error', { error: new Error('decode failed'), trackId: 'on-0' })
    await flush()

    // 只对当前曲目换源一次，且把这个源排除掉
    expect(h.resolveCalls).toEqual(['on-0'])
    expect(h.resolveOptions[0]?.excludeSources).toContain('src-1')
    // 换到的地址来自另一个源，已交给播放器
    expect(h.audio.length).toBe(1)
    expect(h.audio[0].id).toBe('on-0')
    expect(h.audio[0].onlineUrl).toBe('https://other.invalid/on-0.mp3')
    expect(h.audio[0].onlineSource).toBe('src-2')
    const st = usePlayerStore.getState()
    expect(st.currentIndex).toBe(0)
    expect(st.currentTrack?.onlineSource).toBe('src-2')
    expect(st.queue[0].onlineUrl).toBe('https://other.invalid/on-0.mp3')
    expect(st.queue.map((t) => t.id)).toEqual(['on-0', 'on-1'])
    expect(h.toasts.length).toBe(0)
  })

  it('其余源也没有这首歌 → 顺序跳到下一首', async () => {
    h.resolveOk = false
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true })

    audioEvents.emit('error', { error: new Error('decode failed'), trackId: 'on-0' })
    await flush()

    expect(h.resolveCalls).toEqual(['on-0'])
    expect(usePlayerStore.getState().currentIndex).toBe(1)
    expect(usePlayerStore.getState().currentTrack?.id).toBe('on-1')
    // 下一首被交给播放器起播
    expect(h.audio.at(-1)?.id).toBe('on-1')
    // 失败的那一首留在队列里（源缺歌不是文件损坏）
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(['on-0', 'on-1'])
  })

  it('单曲循环下失败仍线性前进，不原地重播坏曲', async () => {
    h.resolveOk = false
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({
      queue: q,
      currentIndex: 0,
      currentTrack: q[0],
      isPlaying: true,
      repeatMode: 'one',
    })

    audioEvents.emit('error', { error: new Error('decode failed'), trackId: 'on-0' })
    await flush()

    expect(usePlayerStore.getState().currentIndex).toBe(1)
    expect(h.audio.at(-1)?.id).toBe('on-1')
  })

  it('整轮队列都失败：有上限地跳过，最后只提示一次并停下', async () => {
    h.resolveOk = false
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({
      queue: q,
      currentIndex: 0,
      currentTrack: q[0],
      isPlaying: true,
      repeatMode: 'all',
    })

    // 第一首失败 → 换源失败 → 跳到第二首
    audioEvents.emit('error', { error: new Error('boom'), trackId: 'on-0' })
    await flush()
    expect(usePlayerStore.getState().currentIndex).toBe(1)
    // 第二首也失败 → 换源失败 → 回到第一首
    audioEvents.emit('error', { error: new Error('boom'), trackId: 'on-1' })
    await flush()
    expect(usePlayerStore.getState().currentIndex).toBe(0)
    // 再失败：已连续两首（一轮）失败 → 停手，不再取址
    audioEvents.emit('error', { error: new Error('boom'), trackId: 'on-0' })
    await flush()

    expect(h.resolveCalls.length).toBe(2)
    expect(usePlayerStore.getState().isPlaying).toBe(false)
    expect(h.toasts.length).toBe(1)
    expect(toastText()).toContain('已启用的音源都放不出')
  })

  it('试听片段（shortStream）同样先换源，不直接停播', async () => {
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true, progress: 5 })

    audioEvents.emit('error', {
      error: { code: 'shortStream', actual: 48.5, expected: 256 },
      trackId: 'on-0',
    })
    await flush()

    expect(h.resolveCalls).toEqual(['on-0'])
    expect(h.audio.at(-1)?.onlineUrl).toBe('https://other.invalid/on-0.mp3')
    expect(h.toasts.length).toBe(0)
  })

  it('旧曲目的失败回调晚到：不换源、不动当前正在播的那一首', async () => {
    const q = [onlineRow(0), onlineRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 1, currentTrack: q[1], isPlaying: true, progress: 30 })

    audioEvents.emit('error', { error: new Error('late'), trackId: 'on-0' })
    await flush()

    expect(h.resolveCalls.length).toBe(0)
    expect(h.toasts.length).toBe(0)
    const st = usePlayerStore.getState()
    expect(st.isPlaying).toBe(true)
    expect(st.progress).toBe(30)
    expect(st.currentTrack?.id).toBe('on-1')
    expect(st.queue.length).toBe(2)
  })
})

describe('不该换源的失败：本地文件与远端媒体库', () => {
  it('本地曲目加载失败：不换源，按既有语义移出队列', async () => {
    const q = [localRow(0), localRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true })

    audioEvents.emit('error', { error: new Error('corrupt'), trackId: 'local-0' })
    await flush()

    expect(h.resolveCalls.length).toBe(0)
    expect(h.toasts.length).toBe(0)
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(['local-1'])
  })

  it('队列只剩一条本地曲目且失败：清空队列，不弹「音源」提示', async () => {
    const q = [localRow(0)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true })

    audioEvents.emit('error', { error: new Error('corrupt'), trackId: 'local-0' })
    await flush()

    expect(h.toasts.length).toBe(0)
    const st = usePlayerStore.getState()
    expect(st.queue.length).toBe(0)
    expect(st.currentTrack).toBeNull()
  })

  it('远端媒体库（NAS）失败：不换源、不自动跳过，停住并提示（防整张歌单被吃光）', async () => {
    const q = [remoteRow(0), remoteRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true })

    audioEvents.emit('error', { error: new Error('nas offline'), trackId: 'nas-0' })
    await flush()

    expect(h.resolveCalls.length).toBe(0)
    const st = usePlayerStore.getState()
    expect(st.currentIndex).toBe(0)
    expect(st.currentTrack?.id).toBe('nas-0')
    expect(st.queue.map((t) => t.id)).toEqual(['nas-0', 'nas-1'])
    expect(h.toasts.length).toBe(1)
    expect(toastText()).toContain('未提供这首歌的完整音频')
  })

  it('远端媒体库的试听片段/短流同样保留原提示与秒数', async () => {
    const q = [remoteRow(0), remoteRow(1)]
    usePlayerStore.setState({ queue: q, currentIndex: 0, currentTrack: q[0], isPlaying: true })

    audioEvents.emit('error', {
      error: { code: 'shortStream', actual: 48.5, expected: 200 },
      trackId: 'nas-0',
    })
    await flush()

    expect(h.resolveCalls.length).toBe(0)
    expect(h.toasts.length).toBe(1)
    expect(toastText()).toContain('49')
    expect(toastText()).not.toContain('未提供这首歌的完整音频')
  })
})

describe('取址失败（源没给出地址）', () => {
  it('换源能拿到地址 → 正常起播，不提示失败', async () => {
    h.failFirst = 1
    const track = unresolved(7)
    await usePlayerStore.getState().playTrack(track)
    await flush()

    // 第一次取址在 playTrack 内部，失败后换源重取一次
    expect(h.resolveCalls).toEqual(['on-7', 'on-7'])
    expect(h.audio.at(-1)?.onlineUrl).toBe('https://other.invalid/on-7.mp3')
    expect(h.toasts.length).toBe(0)
  })

  it('队列只有这一首且换源也失败 → 停止并给出最终提示，不建空地址播放器', async () => {
    h.resolveOk = false
    const track = unresolved(7)

    await usePlayerStore.getState().playTrack(track)
    await flush()

    expect(h.toasts.length).toBe(1)
    expect(toastText()).toContain('已启用的音源都放不出')
    expect(h.audio.length).toBe(0) // 空地址不建播放器
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(['on-7'])
  })
})
