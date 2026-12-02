import type { MetadataRoute } from 'next'

/**
 * PWA manifest（Next.js 會自動提供 /manifest.webmanifest，並在 <head> 加上 <link rel="manifest">）。
 *
 * 用途：讓擁有者把主控台加到手機主畫面，才能收到代理服務的 Web Push（iOS 16.4 以上只有主畫面的
 * standalone Web App 才有推播，見 AGENT_APPROVAL_PLAN_2026-12.md §6.7）。這裡只提供「可安裝」所需的欄位；
 * 不做離線功能，service worker（public/sw.js）也不快取任何頁面或 API。
 *
 * 顏色與 css/globals.css 的 --c-brand（#FA8112）、--c-surface-subtle（#FAF3E1）相同。
 * start_url 目前指向 /dashboard；待簽付款頁（/approvals）上線後可以改成它。
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Settle402',
    short_name: 'Settle402',
    description: 'Settle402 主控台：USDC 微支付的授權、結算與資金管理。',
    lang: 'zh-TW',
    dir: 'ltr',
    start_url: '/dashboard',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#FAF3E1',
    theme_color: '#FA8112',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
