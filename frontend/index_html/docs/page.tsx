'use client'

import { lazy, t } from '@/libs/i18n'
import Link from 'next/link'
import { ArrowRight, BookOpen, Store, Wallet } from 'lucide-react'
import DocsLayout, { DocSection } from '@/js/components/docs/DocsLayout'

/** 文件首頁：只放入口。內容各自在被連到的頁面；事實依據同各頁。 */
const START = lazy(() => ([
  {
    href: '/docs/overview',
    icon: BookOpen,
    title: t("認識 Settle402"),
    body: t("它是什麼、一次付款怎麼完成、錢放在哪裡，以及會收哪些費用。先看這一篇。"),
  },
  {
    href: '/docs/guide',
    icon: Wallet,
    title: t("使用者教學"),
    body: t("登入、入金、讓 Claude 或 AI 代理幫你付款，到出金與取回資金，一步一步來。"),
  },
  {
    href: '/docs/provider',
    icon: Store,
    title: t("成為供應商"),
    body: t("把你的 API 掛上付款，質押註冊後就能收款。"),
  },
]))

const MORE = lazy(() => ([
  { href: '/docs/about', title: t("關於本計畫"), body: t("研究目標、系統組成，以及計畫書預期與實測的對照。") },
  { href: '/docs/risks', title: t("測試與已知風險"), body: t("目前的限制、你要自己承擔的風險，以及測試了哪些項目。") },
  { href: '/docs/privacy', title: t("隱私說明"), body: t("哪些資料任何人查得到、哪些需要錢包簽名、瀏覽器存了什麼。") },
]))

export default function DocsPage() {
  return (
    <DocsLayout
      title={t("文件")}
      description={t("Settle402 讓 AI 代理與 API 服務用 USDC 做小額付款：資金放在鏈上，付款不必每次都等區塊確認。這裡用白話說明怎麼使用。")}
      toc={[
        { id: 'start', label: t("從這裡開始") },
        { id: 'more', label: t("更多說明") },
        { id: 'status', label: t("目前狀態") },
      ]}
    >
      <DocSection id="start" title={t("從這裡開始")}>
        <div className="grid gap-3 md:grid-cols-3">
          {START.map((item) => (
            <Link key={item.href} href={item.href} className="card card-interactive group flex flex-col p-5">
              <item.icon size={22} className="text-ink" aria-hidden />
              <p className="mt-3 text-lg font-semibold text-ink">{item.title}</p>
              <p className="mt-1 flex-1 text-sm leading-relaxed text-text-secondary">{item.body}</p>
              <ArrowRight size={15} className="mt-3 text-text-muted transition-transform group-hover:translate-x-0.5" aria-hidden />
            </Link>
          ))}
        </div>
      </DocSection>

      <DocSection id="more" title={t("更多說明")}>
        <ul className="grid gap-3 sm:grid-cols-3">
          {MORE.map((item) => (
            <li key={item.href}>
              <Link href={item.href} className="group block h-full rounded-[14px] bg-surface px-4 py-3 transition-colors hover:bg-surface-muted">
                <span className="flex items-center gap-1.5 font-medium text-ink">
                  {item.title}
                  <ArrowRight size={14} className="text-text-muted transition-transform group-hover:translate-x-0.5" aria-hidden />
                </span>
                <span className="mt-1 block text-sm leading-relaxed text-text-secondary">{item.body}</span>
              </Link>
            </li>
          ))}
        </ul>
      </DocSection>

      <DocSection id="status" title={t("目前狀態")}>
        <p>{t("Settle402 目前只在 Base Sepolia 測試網運作，只支援 USDC。請勿存入有價值的資產。")}</p>
        <p className="text-sm text-text-muted">{t("USDC 是價值對應美元的穩定幣（1 USDC 約等於 1 美元）。測試網是用沒有價值的測試幣練習的區塊鏈網路，Base Sepolia 是目前使用的那一個。")}</p>
      </DocSection>
    </DocsLayout>
  )
}
