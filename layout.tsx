import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'x402 Network — AI Micropayment Protocol',
  description:
    'Blockchain-based AI micropayment system integrating the x402 Protocol with cross-chain real-time fund settlement mechanisms.',
  keywords: ['x402', 'micropayment', 'blockchain', 'cross-chain', 'DeFi', 'AI', 'settlement'],
  openGraph: {
    title: 'x402 Network',
    description: 'AI Micropayment Protocol with Cross-Chain Settlement',
    type: 'website',
  },
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="zh-TW" suppressHydrationWarning>
      <body className="antialiased">
        {children}
      </body>
    </html>
  )
}
