import type { DownloadQuality, OnlineSourceConfig, OnlineSearchOptions, OnlineTrackSearchResult } from './types'
import { fillMissingCoversFromBatch } from './coverMatch'
import { isProtocolSource, searchEndpointOf } from './auroraPreset'
import { fetchWithTimeout, isTimeoutError } from './fetchWithTimeout'
import { auroraError, toErrorInfo } from './i18n/errors'
import {
  canSearchSource,
  hostContextOf,
  pluginIdOf,
  preflightViaPlugin,
  searchViaPlugin,
  sourceCacheKeyOf as pluginSourceCacheKeyOf,
} from './plugin/executor'
import { hasScriptSourceCandidate } from './plugin/trackAudio'
import { getPlugin } from './plugin/registry'
import { AGGREGATE_SEARCH_PLUGIN_ID, builtinAggregateSource } from './plugin/aggregateSearch'
import { isPluginEnabled } from './plugin/availability'

// 统一默认请求头（部分接口对 UA 敏感），可被源配置的 headers 覆盖
const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json',
}

/** 从响应 JSON 中容错提取结果数组（数组 / results / data / data.song.list / songs / list） */
function extractItems(json: any): any[] {
  if (Array.isArray(json)) return json
  if (json && typeof json === 'object') {
    if (Array.isArray(json.results)) return json.results
    if (Array.isArray(json.data)) {
      // data 可能是数组也可能是 { song: { list: [] } } 这类嵌套，递归一层
      return Array.isArray(json.data)
        ? json.data
        : Array.isArray(json.data?.song?.list)
          ? json.data.song.list
          : []
    }
    if (Array.isArray(json.songs)) return json.songs
    if (Array.isArray(json.list)) return json.list
  }
  return []
}

/** 音质档位的常见扁平字段命名（宽松兼容），值为该音质的播放/下载地址 */
const QUALITY_FIELD_NAMES: Record<DownloadQuality, string[]> = {
  '128': ['url_128', 'url128', '128k', 'lqUrl'],
  '320': ['url_320', 'url320', '320k', 'hqUrl'],
  flac: ['url_flac', 'urlflac', 'flacUrl', 'sqUrl', 'losslessUrl'],
}

/** 从结果项提取多音质地址：优先 qualityUrls 对象，其次常见扁平字段；均无则 undefined */
function extractQualityUrls(item: any): Partial<Record<DownloadQuality, string>> | undefined {
  const urls: Partial<Record<DownloadQuality, string>> = {}
  // qualityUrls / quality_urls 对象：{ "128": url, "320": url, "flac": url }
  const obj = item.qualityUrls || item.quality_urls
  if (obj && typeof obj === 'object') {
    for (const q of ['128', '320', 'flac'] as DownloadQuality[]) {
      if (typeof obj[q] === 'string' && obj[q]) urls[q] = obj[q]
    }
  }
  for (const q of ['128', '320', 'flac'] as DownloadQuality[]) {
    if (urls[q]) continue
    for (const field of QUALITY_FIELD_NAMES[q]) {
      const v = item[field]
      if (typeof v === 'string' && v) {
        urls[q] = v
        break
      }
    }
  }
  return Object.keys(urls).length > 0 ? urls : undefined
}

/**
 * 单个音乐源搜索超时。
 *
 * 取 20s 而不是 10s：音源服务（自己搭的抓取后端）冷启动实测能到 13s 以上 —— 上游首次
 * 请求 QQ 搜索 + 逐个补音质直链，预热后同请求只要 0.7~1.1s。10s 会把「冷」误判成
 * 「坏」，用户看到的是整轮失败。
 *
 * 代价是**真正失败**的源要多等 10s 才报错：搜索是并发多源，其它源的结果不会被它拖住，
 * 但全部失败时要等满这个预算。
 */
const SEARCH_TIMEOUT_MS = 20000

/**
 * 单个音乐源搜索（协议执行器核心）
 * - 端点由音源地址在执行时解析（searchEndpointOf），其中 {query} 替换为 URL 编码后的搜索词；
 *   可选 {quality} 替换为音质档位（128/320/flac）
 * - 响应宽松解析：无播放地址的条目跳过，字段名多种命名兼容
 */
export async function searchMusicSource(
  source: OnlineSourceConfig,
  query: string,
  quality?: DownloadQuality
): Promise<OnlineTrackSearchResult[]> {
  const endpoint = searchEndpointOf(source)
  if (!endpoint.includes('{query}')) {
    throw auroraError('core.error.sourceUrlNoQuery', { name: source.name, query: '{query}' })
  }

  const url = endpoint
    .replace('{query}', encodeURIComponent(query))
    .replace('{quality}', quality || '128')
  let resp: Response
  try {
    resp = await fetchWithTimeout(
      url,
      { headers: { ...DEFAULT_HEADERS, ...(source.headers || {}) } },
      SEARCH_TIMEOUT_MS
    )
  } catch (err) {
    // 超时单独成句（源名 + 超时时长），失败原因交给结构化错误码：哪个源超时了要一眼看出
    if (isTimeoutError(err)) {
      throw auroraError('core.error.sourceTimeout', { name: source.name, ms: SEARCH_TIMEOUT_MS })
    }
    // reason 取归一后的**技术原文**：直接拿 err.message 会在嵌套结构化错误时
    // 把 `AURORA_ERR:{...}` 编码串插进句子（detail 才是给人看的那一份）
    const info = toErrorInfo(err)
    throw auroraError(
      'core.error.sourceRequestFailed',
      { name: source.name, reason: info.detail || info.code },
      String(err)
    )
  }
  if (!resp.ok) throw auroraError('core.error.sourceHttpStatus', { name: source.name, status: resp.status })

  // 读体纳入同一套错误映射：超时/非 JSON 若不在这里分流，用户看到的是 TimeoutError
  // 的编码串（无源名、无「源」语境），而不是「源「X」请求超时（10000ms）」
  let json: any
  try {
    json = (await resp.json()) as any
  } catch (err) {
    if (isTimeoutError(err)) {
      throw auroraError('core.error.sourceTimeout', { name: source.name, ms: SEARCH_TIMEOUT_MS })
    }
    throw auroraError('core.error.sourceNotJson', { name: source.name })
  }
  const rawItems = extractItems(json)

  const results: OnlineTrackSearchResult[] = []
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue
    // 兼容多种字段命名：audioUrl/url/playUrl/play_url/link
    const audioUrl = item.audioUrl || item.url || item.playUrl || item.play_url || item.link
    if (!audioUrl || typeof audioUrl !== 'string') continue // 无播放地址的结果跳过
    const rawId = item.id ?? item.songId ?? item.song_id ?? item.mid
    const idStr = rawId != null ? String(rawId) : String(results.length)
    results.push({
      id: `${source.id}-${idStr}`,
      // 源内曲目 id：自有服务协议在条目上回填 `songmid`（与 id 同值），
      // 客户端据此把 `Track.onlineId` 统一存成源内 id，播放时按 id 取址
      // （见 shared/src/trackResolver.ts）。脚本源没有该字段，回落 `id`。
      songmid: typeof item.songmid === 'string' && item.songmid ? item.songmid : undefined,
      // i18n-exempt: 匹配数据 —— 这两个占位值与 coverMatch.PLACEHOLDER_ARTISTS 同源，
      // 参与标题/歌手匹配与下载文件命名，翻译它等于改匹配规则
      title: String(item.title || item.name || item.songName || '未知歌曲'),
      artist: String(item.artist || item.singer || item.artists || '未知艺术家'),
      album: String(item.album || item.albumName || ''),
      duration: Number(item.duration || item.interval || 0) || 0,
      coverUrl:
        item.coverUrl || item.cover || item.picUrl || item.pic || item.albumPic || undefined,
      audioUrl,
      qualityUrls: extractQualityUrls(item),
      audioSource: typeof item.qualitySource === 'string' && item.qualitySource ? item.qualitySource : undefined,
      audioQuality: typeof item.quality === 'string' && item.quality ? item.quality : undefined,
      source: source.id,
      sourceName: source.name,
    })
  }
  return results
}

/** 有损音频地址特征：.mp3/.ogg/.m4a/.aac 等（含查询串），无损为 .flac/.wav */
const LOSSY_AUDIO_EXT_RE = /\.(mp3|ogg|m4a|aac)([?#]|$)/i

/** 源声称无损但地址实为有损格式（跨平台取址回落的典型特征，曲目匹配常不可靠） */
export function isSuspiciousAudio(result: OnlineTrackSearchResult): boolean {
  return result.audioQuality === 'flac' && LOSSY_AUDIO_EXT_RE.test(result.audioUrl)
}

/**
 * 可疑音源校正（纯函数，便于单测）：
 * 部分第三方源在请求无损时，元数据取自 A 平台、音频却跨平台回落到 B 后端凑数，
 * 曲目匹配不可靠（歌手对、录音是别人的）。检测到「声称 flac 但地址为有损格式」的
 * 条目时，用同一次搜索中 128 档（源的基础档，通常元数据与音频同源、匹配正确）里
 * 同 id 的结果替换音频地址；找不到同 id 时保持原样。
 */
export function correctSuspiciousAudioSources(
  results: OnlineTrackSearchResult[],
  baseline: OnlineTrackSearchResult[]
): OnlineTrackSearchResult[] {
  const byId = new Map<string, OnlineTrackSearchResult>()
  for (const b of baseline) if (b.id && !byId.has(b.id)) byId.set(b.id, b)
  return results.map((r) => {
    if (!isSuspiciousAudio(r)) return r
    const alt = byId.get(r.id)
    if (!alt || isSuspiciousAudio(alt)) return r
    return {
      ...r,
      audioUrl: alt.audioUrl,
      qualityUrls: alt.qualityUrls ?? r.qualityUrls,
      audioSource: alt.audioSource ?? r.audioSource,
      audioQuality: alt.audioQuality ?? r.audioQuality,
    }
  })
}

/**
 * 用「条目自带的 128 档地址」就地替换，等价于拿一次额外 128 搜索来校正。
 * 服务端协议里主档响应会回填 qualityUrls / url_128（多音质直链），
 * 其中 128 档就是这个源的基础档、元数据与音频同源。可用于校正时完全不必再打一次网络。
 */
function correctSuspiciousFromOwnBaseline(
  results: OnlineTrackSearchResult[]
): OnlineTrackSearchResult[] {
  return results.map((r) => {
    if (!isSuspiciousAudio(r)) return r
    const own128 = r.qualityUrls?.['128']
    if (!own128) return r
    // 替换后必须 128 档自身不再可疑，否则保持原样（与 correctSuspiciousAudioSources 同口径）
    if (isSuspiciousAudio({ ...r, audioQuality: '128', audioUrl: own128 })) return r
    return { ...r, audioUrl: own128, audioQuality: '128' }
  })
}

/** 结果里是否还存在「声称无损、地址却有损」的可疑条目 */
function hasSuspicious(results: OnlineTrackSearchResult[]): boolean {
  return results.some((r) => isSuspiciousAudio(r))
}

/**
 * 搜索结果短 TTL 缓存（含并发合流）
 *
 * 为什么值得：搜索结果被「浮层反复开关 / 改字又改回 / 键盘上下切词」反复命中，
 * 而每次 miss 都是一轮完整上游链路。缓存只在内存、进程退出即失效，不落盘、不外发。
 * 取舍：TTL 取 30s——远小于上游直链自身时效（QQ vkey 数小时），
 * 又不至于让用户感知到「搜索结果不新鲜」。失败结果不缓存，避免把一次抖动固化半分钟。
 */
const SEARCH_CACHE_TTL_MS = 30_000
const SEARCH_CACHE_MAX = 200
const searchCache = new Map<string, { at: number; value: OnlineTrackSearchResult[] }>()
const searchInFlight = new Map<string, Promise<OnlineTrackSearchResult[]>>()

/** 清空搜索缓存（音源配置变更时调用）：合流中的请求不受影响，其完成后也不再写入 */
export function clearSearchCache(): void {
  searchCache.clear()
  searchInFlight.clear()
}

/**
 * ─── 形态分派（**已收口到插件层**）──────────────────────────────
 *
 * 本文件其余部分是**原生协议**的执行：端点组装、响应解析、聚合。
 * 源形态差异（协议 / 脚本 / 具体平台实现）不再出现在这里——全部交给
 * `plugin/` 层：判定用 `canSearchSource`，执行用 `searchViaPlugin`。
 *
 * 历史说明：这里曾有 `isLxUsable` / `kind === 'lx'` 两处分支，加第三种形态时
 * 必须同时改本文件。现在新增形态只需注册一个插件，本文件零改动。
 */

/** 源是否应参与聚合搜索（能力判定统一在插件层） */
export function isSearchableSource(source: OnlineSourceConfig | null | undefined): boolean {
  if (!source) return false
  // 协议形态仍要求端点可解析：URL 留空的源按约定只做歌单解析，不参与搜索
  const pluginId = pluginIdOf(source)
  if (pluginId === 'aurora' && !searchEndpointOf(source)) return false
  return canSearchSource(source)
}

/**
 * 音源在结果里的优先级：**不需要你填搜索地址的源在前，自己填服务地址的协议源在后**。
 *
 * 用户自建协议源（`searchEndpointOf` 非空，地址模板由用户在源上填）按约定只做兜底：
 * 别家音源能搜到的同一条录音，优先用别家的地址（脚本源能给的档位往往更高、自建服务
 * 可能只有单一档）。判定落在「端点是不是用户提供的」上，而不是插件 id —— 新增的平台
 * 插件与脚本源自然落在前一档，自建/清单协议源落在后一档。
 */
export function sourcePriorityRank(source: OnlineSourceConfig): number {
  // 两个条件缺一不可：属于协议源插件（端点派生只对它有定义），且真的派生出了搜索端点。
  // 只看端点会把「脚本源填了脚本链接」也当成协议源（服务地址形态同样能拼出 /aurora?query=）。
  return isProtocolSource(source) && searchEndpointOf(source) ? 1 : 0
}

/**
 * 按音源优先级稳定排序搜索结果：先按源优先级，再按音源配置顺序，最后保持源内排名。
 *
 * 只改顺序不改内容：去重、取址、音质校正都已在各自的源里完成；下游（搜索面板的
 * 分组顺序、取址时「同分取先出现者」的判定、歌单导入/加密补档的择优）都按这个顺序取。
 */
export function orderBySourcePriority(
  results: OnlineTrackSearchResult[],
  sources: OnlineSourceConfig[]
): OnlineTrackSearchResult[] {
  if (results.length < 2) return results
  const rankOf = new Map(sources.map((s) => [s.id, sourcePriorityRank(s)]))
  const orderOf = new Map(sources.map((s, i) => [s.id, i]))
  return results
    .map((result, index) => ({ result, index }))
    .sort((a, b) => {
      const rankDiff = (rankOf.get(a.result.source) ?? 0) - (rankOf.get(b.result.source) ?? 0)
      if (rankDiff !== 0) return rankDiff
      const orderDiff = (orderOf.get(a.result.source) ?? 0) - (orderOf.get(b.result.source) ?? 0)
      if (orderDiff !== 0) return orderDiff
      return a.index - b.index
    })
    .map((entry) => entry.result)
}

/** 单源搜索的缓存键（含插件 id，不同插件共用地址也不串味） */
export function sourceCacheKeyOf(source: OnlineSourceConfig): string {
  return pluginSourceCacheKeyOf(source)
}

/**
 * 单源检索分派：交给插件执行器。
 * 脚本形态的条目可能只有元信息（`audioUrl` 为空串 + `trackRef` 令牌），
 * 地址由取址门面按需向源索取 —— 这一点对上层是透明的。
 */
function searchOneSource(
  source: OnlineSourceConfig,
  query: string,
  quality?: DownloadQuality
): Promise<OnlineTrackSearchResult[]> {
  return searchViaPlugin(source, query, quality, hostContextOf(source))
}

/** 单源搜索 + 缓存。命中内存直接返回；同刻同键并发共享同一次网络执行（后到的等前一个）。
 *
 * key 同时纳入「解析出的端点地址」：用户改了音源地址而 id 未变时，缓存必须立刻失效。
 * 返回同一份数组引用——调用方只做遍历与拼接，不就地修改，无需拷贝。
 */
function searchSourceCached(
  source: OnlineSourceConfig,
  query: string,
  quality?: DownloadQuality
): Promise<OnlineTrackSearchResult[]> {
  const key = `${sourceCacheKeyOf(source)}\u0000${quality || ''}\u0000${query}`
  const hit = searchCache.get(key)
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) {
    // LRU 触达：重新插入即移到队尾
    searchCache.delete(key)
    searchCache.set(key, hit)
    return Promise.resolve(hit.value)
  }

  const running = searchInFlight.get(key)
  if (running) return running

  const exec = searchOneSource(source, query, quality)

  const task = exec
    .then((value: OnlineTrackSearchResult[]) => {
      searchCache.delete(key)
      searchCache.set(key, { at: Date.now(), value })
      while (searchCache.size > SEARCH_CACHE_MAX) {
        const oldest = searchCache.keys().next().value
        if (oldest === undefined) break
        searchCache.delete(oldest)
      }
      return value
    })
    .finally(() => {
      searchInFlight.delete(key)
    })
  searchInFlight.set(key, task)
  return task
}

/**
 * 这条源是不是**脚本源**（播放时按平台现取地址）。
 *
 * 先看插件声明（`script.host` 宿主依赖），再回落到协议形态字段：内置插件与声明式
 * 插件对这件事的说法不同，但「能跑脚本」的判据只有一个 —— 这一层不该出现第二份名单。
 */
function isScriptSource(source: OnlineSourceConfig): boolean {
  const plugin = getPlugin(pluginIdOf(source))
  if (plugin?.requires?.some((req) => req.id === 'script.host')) return true
  // 插件没声明脚本宿主时回落到形态字段：`pluginId` 优先（v13 起唯一标识），
  // `kind` 是老配置的只读兼容层（v13 前只有它）。
  return pluginIdOf(source) === 'lx' || String(source.kind || '').trim() === 'lx'
}

/**
 * 兜底搜索：配置的音源一条结果都给不出时，交给内置「聚合搜索」再搜一次。
 *
 * ## 为什么是这个触发条件
 *
 * 「音源没有搜索能力」在运行期**无法静态判定**：洛雪脚本的 search 能力藏在脚本里
 * （协议允许 `search`/`musicSearch`，实测多数脚本只实现 `musicUrl`），配置里看不出来。
 * 而「跑完一轮一条结果都没有」正是这件事的**可观测后果** —— 用结果判定，比让用户
 * 先去插件面板确认「这条脚本会不会搜」靠谱得多，也不会给正常搜索加任何延迟。
 *
 * ## 为什么过滤掉播不了的条目
 *
 * 本插件只补搜索、不补取址：曲目地址要由用户配的脚本在播放时现取。
 * 没有一个脚本源认领得到（`hasScriptSourceCandidate` 同步判定），这些条目就只是
 * 「点了播不了」的诱饵 —— 宁可继续回「没找到」。
 */
async function searchBuiltinFallback(
  query: string,
  quality: DownloadQuality | undefined,
  sources: OnlineSourceConfig[]
): Promise<OnlineTrackSearchResult[]> {
  // 插件被用户关掉就不跑：兜底也要尊重启停开关，否则用户在设置里关了个寂寞
  if (!isPluginEnabled(AGGREGATE_SEARCH_PLUGIN_ID)) return []

  // 只把结果交给**脚本源**：脚本是唯一能在播放时按平台现取地址的形态
  // （协议形态的源只认自己协议里的 id，喂它别家的 songmid 必然取不到）。
  // 判据看插件声明的宿主依赖，而不是硬编码 'lx'：将来多一种脚本形态不用改这里。
  const scriptSources = sources.filter((s) => s.enabled && isScriptSource(s))
  if (scriptSources.length === 0) return []

  const fallback = builtinAggregateSource()
  const check = await preflightViaPlugin(fallback, hostContextOf(fallback))
  if (!check.ok) {
    console.warn(`[歌源] 内置聚合搜索不可用：${check.reason || '前置检查未通过'}`)
    return []
  }

  let hits: OnlineTrackSearchResult[]
  try {
    hits = await searchSourceCached(fallback, query, quality)
  } catch (err) {
    console.warn('[歌源] 内置聚合搜索失败:', err)
    return []
  }

  return hits.filter((hit) =>
    hasScriptSourceCandidate(scriptSources, {
      ...(hit.trackRef ? { trackRef: hit.trackRef } : {}),
      onlineSource: hit.source,
      onlineId: hit.songmid || hit.id,
      onlineUrl: hit.audioUrl,
      title: hit.title,
      artist: hit.artist,
      album: hit.album,
      duration: hit.duration,
    })
  )
}

/**
 * 搜索结果的最后一道收尾：同批借用封面（无封面条目借同一录音带封面的条目）。
 *
 * 不发请求、不重排、不改其它字段；借不到就保持原样，由渲染层回落官方兜底图。
 */
function finish(results: OnlineTrackSearchResult[]): OnlineTrackSearchResult[] {
  return fillMissingCoversFromBatch(results)
}

/**
 * 聚合在线搜索：并发调用所有启用的源
 * - 单源失败不影响其他源；全部失败时抛错，前端展示直白的中文网络错误提示
 * - 请求音质非 128 时，另有 128 档用于可疑音源校正（见 correctSuspiciousAudioSources）
 *
 * 降低搜索耗时的三层手段（全部在客户端侧，源端无需配合）：
 * 1) 校正优先**就地取材**：主档结果若自带 qualityUrls['128']，直接用它替换可疑地址，
 *    完全省掉「再搜一次 128 档」那一整轮往返。实测源在 flac 请求下会回填 url_128，
 *    因此绝大多数情况都走这条零成本路径。
 * 2) 就地取材不成立（主档没回填 128 档：源不支持多音质）时，才补拉一次 128 基线档，
 *    且与主档**同轮并发**；旧实现是主档 await 完成后才发起的串行第二跳，白白多等一倍。
 * 3) 走 searchSourceCached：重复词命中内存，连一次往返都不出。
 */
export async function searchOnlineTracks(
  query: string,
  options?: OnlineSearchOptions
): Promise<OnlineTrackSearchResult[]> {
  const trimmed = (query || '').trim()
  const requested = (options?.sources || []).filter((s) => isSearchableSource(s))
  if (!trimmed || requested.length === 0) return []

  // 执行前置检查：由插件自己判断「这条源此刻能不能跑」。
  // 历史实现里这里是 `kind === 'lx'` 的专属分支（宿主是否装配、脚本能否下载）；
  // 收进插件层后，新增形态无需再改本文件。
  const sources: OnlineSourceConfig[] = []
  for (const s of requested) {
    const check = await preflightViaPlugin(s, hostContextOf(s))
    if (!check.ok) {
      console.warn(`[歌源] 跳过音源「${s.name}」：${check.reason || '前置检查未通过'}`)
      continue
    }
    sources.push(s)
  }
  if (sources.length === 0) return []

  const quality = options?.quality
  // 只有非 128 档才可能有「声称 flac」的可疑项；128 档自身永远不需要额外基线
  const qualityMatters = !!quality && quality !== '128'

  const mainSettled = await Promise.all(
    sources.map((s) =>
      searchSourceCached(s, trimmed, quality).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason })
      )
    )
  )
  const results: OnlineTrackSearchResult[] = []
  let allFailed = true
  for (let i = 0; i < mainSettled.length; i++) {
    const r = mainSettled[i]
    if (r.status === 'fulfilled') {
      allFailed = false
      results.push(...r.value)
    } else {
      console.warn(`[歌源] 「${sources[i].name}」搜索失败:`, r.reason)
    }
  }
  // 兜底：一条结果都没有（典型：只配了只有取址能力的洛雪脚本）→ 内置聚合搜索
  if (results.length === 0) {
    results.push(...(await searchBuiltinFallback(trimmed, quality, sources)))
  }
  if (allFailed && results.length === 0) {
    throw auroraError('core.error.allSourcesFailed')
  }

  // 结果顺序＝优先级：其它音源在前，自建协议源兜底（面板分组、取址择优都按此顺序）
  if (!qualityMatters) return finish(orderBySourcePriority(results, sources))

  // 第一层：大多数源在主档响应里已回填 128 档地址，就地校正，零额外往返
  const inPlace = correctSuspiciousFromOwnBaseline(results)
  if (!hasSuspicious(inPlace)) return finish(orderBySourcePriority(inPlace, sources))

  // 第二层：仍有就地校正不了的可疑项（主档没回填 128 档）→ 补拉 128 基线档。
  // 失败静默忽略，此时保留就地校正的结果即可（比串行版严格不差）
  // 洛雪源条目 audioUrl 为空串、不带音质声明，既不可能是可疑项，补拉基线对它也无意义，故排除在外。
  // 排除脚本源：按插件判定（v13 起新配置只有 pluginId，`kind` 缺席）
  const auroraSources = sources.filter((s) => pluginIdOf(s) !== 'lx')
  if (auroraSources.length === 0) return finish(orderBySourcePriority(inPlace, sources))
  const baselineSettled = await Promise.all(
    auroraSources.map((s) =>
      searchSourceCached(s, trimmed, '128').then(
        (value) => ({ status: 'fulfilled' as const, value }),
        () => ({ status: 'rejected' as const, value: [] as OnlineTrackSearchResult[] })
      )
    )
  )
  const baseline: OnlineTrackSearchResult[] = []
  for (const r of baselineSettled) if (r.status === 'fulfilled') baseline.push(...r.value)
  if (baseline.length === 0) return finish(orderBySourcePriority(inPlace, sources))

  // 补拉到的基线档对「就地没修好的」那批继续兜底，最终口径与串行版一致
  return finish(orderBySourcePriority(correctSuspiciousAudioSources(inPlace, baseline), sources))
}
