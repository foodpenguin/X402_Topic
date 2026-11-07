import type { Metadata } from 'next'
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
