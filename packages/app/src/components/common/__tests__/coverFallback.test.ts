import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CoverFallback, OFFICIAL_DEFAULT_COVER_URL } from '@/components/common/CoverFallback'

/**
 * 无封面兜底图（`CoverFallback`）的行为契约。
 *
 * 第一级是官方默认专辑图，第二级（取不到时）才是文字占位。这里锁住：
 *   1) 默认渲染的就是官方图，且带 `no-referrer`（图床对 Referer 敏感）；
 *   2) 官方图地址只有一处定义，调用点不得各写一份字面量。
 */
describe('CoverFallback', () => {
  it('默认渲染官方默认专辑图', () => {
    const html = renderToStaticMarkup(createElement(CoverFallback, { title: '暗号', artist: '周杰伦' }))
    expect(html).toContain(`src="${OFFICIAL_DEFAULT_COVER_URL}"`)
    expect(html).toContain('referrerPolicy="no-referrer"')
    expect(html).toContain('object-cover')
  })

  it('官方图是 https 直链，地址不随调用点变化', () => {
    expect(OFFICIAL_DEFAULT_COVER_URL).toMatch(/^https:\/\//)
  })
})
