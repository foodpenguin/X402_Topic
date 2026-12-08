import { getLang, lazy, t } from '@/libs/i18n'
export const site = lazy(() => ({
  title: t("Settle402 — AI 微支付結算協定"),
  description:
    t("使用者預存 USDC、簽署有上限的支付憑證，供應商離線驗證後直接提供服務，用量逐筆上鏈結算；Gateway 不可用時仍可自行結算與退出。"),
  keywords: ['Settle402', 'x402', 'micropayment', 'USDC', 'AI agent', 'Base', 'CCTP', 'settlement'],
  ogTitle: 'Settle402',
  ogDescription: 'USDC micropayments for AI APIs — offline-verifiable credentials, per-item on-chain settlement, on-chain exit.',
  locale: 'zh-TW' as const,
}))

/**
 * 產品名稱。圖示見 js/components/brand/BrandIcon.tsx。
 * 協議本身仍是 x402；Settle402 是建立在 x402 上的結算服務與介面名稱。
 */
export const brand = lazy(() => ({
  name: 'Settle402',
  tagline: t("AI 微支付結算協定"),
  network: 'Base Sepolia',
}))

/**
 * 計畫的完整名稱：首頁主標下方、頁尾與文件中的「關於本計畫」（/docs/about）都會完整顯示。
 * 中英文都顯示，primary（主行）跟著目前介面語言，secondary 是另一種語言。
 */
const PROJECT_TITLE_ZH = '基於區塊鏈之 AI 微支付系統設計：結合 x402 協議與跨鏈即時資金結算機制'
const PROJECT_TITLE_EN =
  'Design of a Blockchain-Based AI Micropayment System: Integrating the x402 Protocol with Cross-Chain Real-Time Fund Settlement Mechanisms'

export const project = lazy(() => {
  const en = getLang() === 'en'
  return {
    titleZh: PROJECT_TITLE_ZH,
    titleEn: PROJECT_TITLE_EN,
    primary: en ? PROJECT_TITLE_EN : PROJECT_TITLE_ZH,
    secondary: en ? PROJECT_TITLE_ZH : PROJECT_TITLE_EN,
  }
})

/** 官網的頂部導覽。帳戶與資金操作在主控台（側邊導覽）。 */
export const navLinks = lazy(() => ([
  { href: '/providers', label: t("供應商目錄") },
  { href: '/docs', label: t("文件") },
] as const))

export type ConsoleIcon =
  | 'overview'
  | 'credentials'
  | 'activity'
  | 'agentService'
  | 'approvals'
  | 'deposit'
  | 'withdraw'
  | 'exit'
  | 'disputes'
  | 'provider'
  | 'settings'
  | 'evidence'
  | 'integration'

export interface ConsoleNavItem {
  href: string
  label: string
  icon: ConsoleIcon
}

/** 主控台的側邊導覽，依工作分組。 */
export const consoleNav: { group: string; items: ConsoleNavItem[] }[] = lazy(() => ([
  {
    group: t("帳戶"),
    items: [
      { href: '/dashboard', label: t("總覽"), icon: 'overview' },
      { href: '/credentials', label: t("支付憑證"), icon: 'credentials' },
      { href: '/activity', label: t("鏈上活動"), icon: 'activity' },
      { href: '/agent', label: t("Claude 代理"), icon: 'agentService' },
      { href: '/approvals', label: t("待簽付款"), icon: 'approvals' },
    ],
  },
  {
    group: t("資金"),
    items: [
      { href: '/deposit', label: t("入金"), icon: 'deposit' },
      { href: '/withdraw', label: t("出金"), icon: 'withdraw' },
      { href: '/exit', label: t("鏈上退出（Exit）"), icon: 'exit' },
      { href: '/disputes', label: t("支付爭議"), icon: 'disputes' },
    ],
  },
  {
    group: t("供應商"),
    items: [
      { href: '/provider-dashboard', label: t("收益總覽"), icon: 'provider' },
      { href: '/provider-dashboard/evidence', label: t("結算證據"), icon: 'evidence' },
      { href: '/provider-dashboard/integration', label: t("整合教學"), icon: 'integration' },
      { href: '/provider-dashboard/settings', label: t("註冊與質押"), icon: 'settings' },
    ],
  },
]))

/** 不是供應商時，側欄的供應商群組只留這一項（連到註冊與質押頁）。 */
export const becomeProviderNav: ConsoleNavItem = lazy(() => ({ href: '/provider-dashboard/settings', label: t("成為供應商"), icon: 'settings' as const }))

export const footerLinks: Record<string, { label: string; href: string }[]> = lazy(() => ({
  主控台: [
    { label: t("帳戶總覽"), href: '/dashboard' },
    { label: t("入金"), href: '/deposit' },
    { label: t("出金"), href: '/withdraw' },
    { label: t("供應商後台"), href: '/provider-dashboard' },
    { label: t("使用者教學"), href: '/docs/guide' },
  ],
  開發者: [
    { label: t("文件"), href: '/docs' },
    { label: t("成為供應商"), href: '/docs/provider' },
    { label: t("測試與已知風險"), href: '/docs/risks' },
    { label: t("隱私說明"), href: '/docs/privacy' },
  ],
  計畫: [
    { label: t("關於本計畫"), href: '/docs/about' },
    { label: t("供應商目錄"), href: '/providers' },
  ],
}))

/** 目前部署實際使用的鏈。 */
export const supportedChains = lazy(() => ([
  { name: 'Base Sepolia', role: t("結算鏈（Vault 所在）") },
  { name: 'Ethereum Sepolia', role: t("跨鏈入金來源") },
  { name: 'Arbitrum Sepolia', role: t("跨鏈入金來源") },
]))
