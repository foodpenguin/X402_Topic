export const site = {
  title: 'x402 Network — AI Micropayment Protocol',
  description:
    'Blockchain-based AI micropayment system integrating the x402 Protocol with cross-chain real-time fund settlement mechanisms.',
  keywords: ['x402', 'micropayment', 'blockchain', 'cross-chain', 'DeFi', 'AI', 'settlement'],
  ogTitle: 'x402 Network',
  ogDescription: 'AI Micropayment Protocol with Cross-Chain Settlement',
  locale: 'zh-TW' as const,
}

export const navLinks = [
  { href: '/', label: '首頁' },
  { href: '/providers', label: '供應商列表' },
  { href: '/docs', label: '文件' },
  { href: '/dashboard', label: '儀表板' },
  { href: '/deposit', label: '入金' },
]

export const footerLinks = {
  協議: [
    { label: '文件', href: '/docs' },
    { label: '白皮書', href: '/docs/whitepaper' },
    { label: 'GitHub', href: 'https://github.com' },
    { label: '審計報告', href: '/docs/audit' },
  ],
  產品: [
    { label: '供應商列表', href: '/providers' },
    { label: '用戶儀表板', href: '/dashboard' },
    { label: '供應商儀表板', href: '/provider-dashboard' },
    { label: 'API 文件', href: '/docs/api' },
  ],
  社群: [
    { label: 'Twitter', href: 'https://twitter.com' },
    { label: 'Discord', href: 'https://discord.com' },
    { label: 'Telegram', href: 'https://telegram.org' },
    { label: '部落格', href: '/blog' },
  ],
}

export const supportedChains = [
  'Ethereum',
  'Arbitrum',
  'Base',
  'Optimism',
  'Polygon',
  'Avalanche',
]
