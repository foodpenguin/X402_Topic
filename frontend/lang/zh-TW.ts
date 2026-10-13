export const site = {
  title: 'x402 — AI API 的 USDC 微支付協議',
  description:
    '使用者預存 USDC、簽署有上限的支付憑證，供應商離線驗證後直接提供服務，用量逐筆上鏈結算；Gateway 不可用時仍可自行結算與退出。',
  keywords: ['x402', 'micropayment', 'USDC', 'AI agent', 'Base', 'CCTP', 'settlement'],
  ogTitle: 'x402',
  ogDescription: 'USDC micropayments for AI APIs — offline-verifiable credentials, per-item on-chain settlement, on-chain exit.',
  locale: 'zh-TW' as const,
}

export const brand = {
  name: 'x402',
  product: 'x402 Pay',
  network: 'Base Sepolia',
}

/** 主要導覽（應用程式頁面）。首頁由 Logo 進入。 */
export const navLinks = [
  { href: '/dashboard', label: '總覽' },
  { href: '/deposit', label: '入金' },
  { href: '/providers', label: '供應商' },
  { href: '/provider-dashboard', label: '供應商後台' },
  { href: '/docs', label: '文件' },
] as const

export const footerLinks: Record<string, { label: string; href: string }[]> = {
  產品: [
    { label: '帳戶總覽', href: '/dashboard' },
    { label: '入金', href: '/deposit' },
    { label: '供應商', href: '/providers' },
    { label: '供應商後台', href: '/provider-dashboard' },
  ],
  開發者: [
    { label: '文件', href: '/docs' },
    { label: 'API 參考', href: '/docs/api' },
    { label: '協議說明', href: '/docs/whitepaper' },
    { label: '安全與審查', href: '/docs/audit' },
  ],
  專案: [
    { label: '更新紀錄', href: '/blog' },
    { label: 'GitHub', href: 'https://github.com/foodpenguin/X402_Topic' },
  ],
}

/** 目前部署實際使用的鏈（D7、D11）。 */
export const supportedChains = [
  { name: 'Base Sepolia', role: '結算鏈（Vault 所在）' },
  { name: 'Ethereum Sepolia', role: '跨鏈入金來源' },
]
