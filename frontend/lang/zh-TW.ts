export const site = {
  title: 'Settle402 — AI 微支付結算協定',
  description:
    '使用者預存 USDC、簽署有上限的支付憑證，供應商離線驗證後直接提供服務，用量逐筆上鏈結算；Gateway 不可用時仍可自行結算與退出。',
  keywords: ['Settle402', 'x402', 'micropayment', 'USDC', 'AI agent', 'Base', 'CCTP', 'settlement'],
  ogTitle: 'Settle402',
  ogDescription: 'USDC micropayments for AI APIs — offline-verifiable credentials, per-item on-chain settlement, on-chain exit.',
  locale: 'zh-TW' as const,
}

/**
 * 產品名稱。圖示位置見 js/components/brand/BrandIcon.tsx（目前為預留的佔位，之後換成正式圖示）。
 * 協議本身仍是 x402；Settle402 是建立在 x402 上的結算服務與介面名稱。
 */
export const brand = {
  name: 'Settle402',
  tagline: 'AI 微支付結算協定',
  network: 'Base Sepolia',
}

/** 計畫的完整名稱：首頁主標下方、頁尾與「關於本計畫」頁都會完整顯示。 */
export const project = {
  titleZh: '基於區塊鏈之 AI 微支付系統設計：結合 x402 協議與跨鏈即時資金結算機制',
  titleEn:
    'Design of a Blockchain-Based AI Micropayment System: Integrating the x402 Protocol with Cross-Chain Real-Time Fund Settlement Mechanisms',
}

/** 官網的頂部導覽。帳戶與資金操作在主控台（側邊導覽）。 */
export const navLinks = [
  { href: '/', label: '產品' },
  { href: '/providers', label: '供應商' },
  { href: '/docs', label: '文件' },
  { href: '/blog', label: '更新紀錄' },
  { href: '/about', label: '關於本計畫' },
] as const

export type ConsoleIcon =
  | 'overview'
  | 'credentials'
  | 'activity'
  | 'deposit'
  | 'withdraw'
  | 'exit'
  | 'disputes'
  | 'provider'
  | 'settings'
  | 'evidence'

export interface ConsoleNavItem {
  href: string
  label: string
  icon: ConsoleIcon
}

/** 主控台的側邊導覽，依工作分組。 */
export const consoleNav: { group: string; items: ConsoleNavItem[] }[] = [
  {
    group: '帳戶',
    items: [
      { href: '/dashboard', label: '總覽', icon: 'overview' },
      { href: '/credentials', label: '支付憑證', icon: 'credentials' },
      { href: '/activity', label: '鏈上活動', icon: 'activity' },
    ],
  },
  {
    group: '資金',
    items: [
      { href: '/deposit', label: '入金', icon: 'deposit' },
      { href: '/withdraw', label: '出金', icon: 'withdraw' },
      { href: '/exit', label: '鏈上退出', icon: 'exit' },
      { href: '/disputes', label: '支付爭議', icon: 'disputes' },
    ],
  },
  {
    group: '供應商',
    items: [
      { href: '/provider-dashboard', label: '收益總覽', icon: 'provider' },
      { href: '/provider-dashboard/evidence', label: '結算證據', icon: 'evidence' },
      { href: '/provider-dashboard/settings', label: '註冊與質押', icon: 'settings' },
    ],
  },
]

export const footerLinks: Record<string, { label: string; href: string }[]> = {
  主控台: [
    { label: '帳戶總覽', href: '/dashboard' },
    { label: '入金', href: '/deposit' },
    { label: '出金', href: '/withdraw' },
    { label: '供應商後台', href: '/provider-dashboard' },
  ],
  開發者: [
    { label: '文件', href: '/docs' },
    { label: 'API 參考', href: '/docs/api' },
    { label: '協議說明', href: '/docs/whitepaper' },
    { label: '安全與審查', href: '/docs/audit' },
  ],
  計畫: [
    { label: '關於本計畫', href: '/about' },
    { label: '更新紀錄', href: '/blog' },
    { label: '供應商目錄', href: '/providers' },
  ],
}

/** 目前部署實際使用的鏈（D7、D11）。 */
export const supportedChains = [
  { name: 'Base Sepolia', role: '結算鏈（Vault 所在）' },
  { name: 'Ethereum Sepolia', role: '跨鏈入金來源' },
]
