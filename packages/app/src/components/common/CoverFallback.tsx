import { useState } from 'react'
import { CoverPlaceholder } from '@/components/common/CoverPlaceholder'
import { cn } from '@/lib/utils'

/**
 * 无封面时的兜底图：先用官方默认专辑图（QQ 音乐 `mediastyle` 的通用专辑占位），
 * 该图取不到（离线、被拦截、资源下线）时再退回 `CoverPlaceholder` 的「首字 + 稳定渐变」。
 *
 * 为什么不再直接用文字占位：歌源里无专辑的条目（UGC 翻唱/搬运）成片出现，首字块
 * 在列表里与真实封面差异过大，读起来像未加载完成；官方默认专辑图与真实封面同构
 * （方形、居中音符），列表观感统一。文字占位保留为**最后一级**兜底，因为它是唯一
 * 不依赖网络的形态——离线时不能连占位都变成碎图。
 *
 * 图片本身极简（300×300 浅灰圆底 + 音符，约 1.8KB），浏览器缓存一次即可，
 * 不做本地打包：与官方播放器保持同一张图，资源地址变化时不必发版。
 */

/** 官方默认专辑图（QQ 音乐通用占位，实测 200 / image/png / 约 1.8KB） */
export const OFFICIAL_DEFAULT_COVER_URL = 'https://y.gtimg.cn/mediastyle/global/img/album_300.png'

export interface CoverFallbackProps {
  /** 歌名：仅在最末级文字占位时使用 */
  title?: string
  /** 歌手：同上 */
  artist?: string
  className?: string
}

export function CoverFallback({ title, artist, className }: CoverFallbackProps) {
  const [failed, setFailed] = useState(false)
  if (failed) return <CoverPlaceholder title={title} artist={artist} className={className} />
  return (
    <img
      src={OFFICIAL_DEFAULT_COVER_URL}
      alt=""
      aria-hidden
      draggable={false}
      loading="lazy"
      decoding="async"
      // 与其它远端封面一致：图床对 Referer 敏感，且本地缓存读取时无需该策略
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={cn('w-full h-full object-cover', className)}
    />
  )
}
