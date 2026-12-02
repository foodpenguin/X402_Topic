import type { Metadata, Viewport } from 'next'
import '../css/globals.css'
import { site } from '@/lang/zh-TW'
import { LANG_BOOT_SCRIPT } from '@/libs/i18n'
import { THEME_BOOT_SCRIPT } from '@/libs/theme'
import AppProviders from '@/js/components/AppProviders'

export const metadata: Metadata = {
  title: site.title,
  description: site.description,
  keywords: site.keywords,
  openGraph: {
    title: site.ogTitle,
    description: site.ogDescription,
    type: 'website',
  },
  // PWA：manifest 由 app/manifest.ts 提供（Next 自動加上 <link rel="manifest">）。
  // iOS 的「加入主畫面」不讀 manifest 的圖示，要靠 apple-touch-icon（180x180）與 apple-mobile-web-app-* 標籤；
  // iOS 16.4 以上只有從主畫面開啟的 Web App 才能收推播（見 libs/push.ts）。
  icons: {
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  appleWebApp: {
    capable: true,
    title: 'Settle402',
    statusBarStyle: 'default',
  },
}

// Next 14 把 themeColor 從 metadata 移到 viewport（放在 metadata 會有建置警告）。與 app/manifest.ts 的 theme_color 相同（--c-brand）。
export const viewport: Viewport = {
  themeColor: '#FA8112',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang={site.locale} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: LANG_BOOT_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body className="antialiased font-sans">
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  )
}
