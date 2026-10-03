import type { Metadata } from 'next'
import '../css/globals.css'
import { site } from '@/lang/zh-TW'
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
      <body className="antialiased font-sans">
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  )
}
