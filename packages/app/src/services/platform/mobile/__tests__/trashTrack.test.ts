/**
 * 「删除歌曲」在移动端的真实行为：音频文件移入隔离目录 `.trash/`，再清曲库记录。
 *
 * 为什么值得单独钉住：Android 没有可用的系统回收站通道（见 platform/mobile/index.ts
 * 的 TRACK_TRASH_DIR 注释），直接 deleteFile 就是不可恢复的删除，而「只是把记录删掉、
 * 文件留在原处」又会被下一次扫描原样扫回来 —— 两种错法用户都会读成「删除没生效」。
 *
 * 数据库用桩注入（MobileDatabase 的 SQLite 初始化需要原生容器，另有测试覆盖），
 * 本文件只关心「什么时候动文件、什么时候删记录」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const FIXTURE_ID = '00000000-0000-0000-0000-000000000000'

const state = vi.hoisted(() => ({
  files: new Map<string, { size: number; mtime: number }>(),
  failRename: false,
}))

/** 桩库：只实现 trashTrack 用到的三个方法 */
const dbRows = new Map<string, Record<string, unknown>>()

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    isPluginAvailable: () => false,
    convertFileSrc: (p: string) => `https://localhost/_capacitor_file_${p.replace(/^file:\/\//, '')}`,
  },
  CapacitorHttp: { get: async () => ({ status: 200, data: '' }) },
}))

vi.mock('@capacitor/filesystem', () => {
  const trim = (p: string) => p.replace(/\/+$/, '')
  const Filesystem = {
    async mkdir() {},
    async readdir({ path }: { path: string }) {
      const prefix = `${trim(path)}/`
      const names = new Set<string>()
      for (const file of state.files.keys()) {
        if (!file.startsWith(prefix)) continue
        const rest = file.slice(prefix.length)
        if (!rest || rest.includes('/')) continue
        names.add(rest)
      }
      return { files: [...names].map((name) => ({ name, type: 'file' as const })) }
    },
    async getUri({ path }: { path: string }) {
      return { uri: `file:///data/user/0/com.aurora.music/files/${trim(path)}` }
    },
    async stat({ path }: { path: string }) {
      if (!state.files.has(path)) throw new Error('File does not exist')
      return { type: 'file' as const, size: 1, mtime: 1, uri: `file://${path}` }
    },
    async readFile() {
      throw new Error('File does not exist')
    },
    async writeFile({ path }: { path: string }) {
      state.files.set(path, { size: 1, mtime: 1 })
      return { uri: `file://${path}` }
    },
    async deleteFile({ path }: { path: string }) {
      state.files.delete(path)
    },
    async rename({ from, to }: { from: string; to: string }) {
      if (state.failRename) throw new Error('rename failed')
      const file = state.files.get(from)
      if (!file) throw new Error('File does not exist')
      state.files.delete(from)
      state.files.set(to, file)
    },
    async rmdir() {},
  }
  return { Directory: { Data: 'DATA', ExternalStorage: 'EXTERNAL' }, Filesystem }
})

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  SQLiteConnection: class {},
  SQLiteDBConnection: class {},
}))

vi.mock('music-metadata-browser', () => ({ parseBlob: async () => ({ common: {}, format: {} }) }))

vi.mock('@/services/permission', () => ({
  requestMediaPermissions: async () => true,
  checkAllFilesAccess: async () => true,
  openAllFilesAccessSettings: async () => {},
}))

// 数据库整体打桩：本文件只验证文件与记录的先后关系，不看 SQL 行为
vi.mock('../database', () => ({
  MobileDatabase: class {
    async init() {}
    async getTrackById(id: string) {
      return dbRows.get(id) ?? null
    }
    async deleteTrack(id: string) {
      dbRows.delete(id)
    }
    async getAllTracks() {
      return [...dbRows.values()]
    }
  },
}))

vi.mock('../mediaCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mediaCache')>()
  return {
    ...actual,
    awaitCachedAudio: async () => ({ src: 'https://localhost/cache/a.mp3' }),
    cancelCachedAudio: async () => {},
    configureMobileMediaCache: async () => {},
    getMobileCacheUsage: async () => ({ usedBytes: 0, count: 0 }),
    clearMobileMediaCache: async () => {},
    removeMobileCoverFile: async () => {},
  }
})

const FIXTURE_TRACK = {
  id: FIXTURE_ID,
  path: 'Music/Aurora Test/a.mp3',
  title: 'fixture',
  artist: 'fixture',
  album: 'fixture',
  duration: 12,
  addedAt: 1,
}

async function setupPlatform() {
  const { createMobilePlatform } = await import('../index')
  return createMobilePlatform() as unknown as Record<string, any>
}

beforeEach(() => {
  state.files.clear()
  state.failRename = false
  dbRows.clear()
  dbRows.set(FIXTURE_ID, { ...FIXTURE_TRACK })
  state.files.set(FIXTURE_TRACK.path, { size: 1, mtime: 1 })
})

describe('trashTrack 删除歌曲（移动端）', () => {
  it('音频文件移入 .trash/，曲库记录被移除', async () => {
    const platform = await setupPlatform()

    const remaining = await platform.trashTrack(FIXTURE_ID)

    expect(remaining).toEqual([])
    // 原位置必须没有这个文件：否则下次扫描会原样扫回来，「删除」等于无效
    expect(state.files.has(FIXTURE_TRACK.path)).toBe(false)
    // 文件在隔离目录里还能找回（Android 无系统回收站，这是唯一的后悔药）
    const trashed = [...state.files.keys()].filter((p) => p.startsWith('Music/Aurora Music/.trash/'))
    expect(trashed).toHaveLength(1)
    expect(trashed[0]).toContain('a.mp3')
  })

  it('移文件失败时保留记录并抛出：留下「记录没了、文件还在」比失败本身更糟', async () => {
    const platform = await setupPlatform()
    state.failRename = true

    await expect(platform.trashTrack(FIXTURE_ID)).rejects.toThrow('rename failed')

    // 记录仍在：下次扫描还能与文件对上，不会留下扫到的孤儿文件
    expect(dbRows.has(FIXTURE_ID)).toBe(true)
    expect(state.files.has(FIXTURE_TRACK.path)).toBe(true)
  })

  it('文件已不在磁盘上：只清记录，不报错（目标状态已达成）', async () => {
    const platform = await setupPlatform()
    state.files.clear()

    const remaining = await platform.trashTrack(FIXTURE_ID)

    expect(remaining).toEqual([])
    expect(dbRows.has(FIXTURE_ID)).toBe(false)
  })

  it('远端曲目（带 sourceId）没有本机文件：只清记录，不碰文件系统', async () => {
    dbRows.set(FIXTURE_ID, { ...FIXTURE_TRACK, sourceId: 'lib-fixture', path: `webdav:lib-fixture/${FIXTURE_ID}.flac` })
    const platform = await setupPlatform()

    const remaining = await platform.trashTrack(FIXTURE_ID)

    expect(remaining).toEqual([])
    expect(dbRows.has(FIXTURE_ID)).toBe(false)
  })

  it('隔离目录名以点开头：scanner 的 walkDir 会跳过它，删掉的歌不会被扫回来', async () => {
    const { TRACK_TRASH_DIR } = await import('../index')

    expect(TRACK_TRASH_DIR.split('/').pop()?.startsWith('.')).toBe(true)
  })
})
