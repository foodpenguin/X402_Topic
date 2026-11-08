'use client'

import { lazy, t, tn } from '@/libs/i18n'
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import DocsLayout, { Code, DocSection, DocTable } from '@/js/components/docs/DocsLayout'

/** 文件概覽。依據：AGENTS.md、Protocol_Spec_v3.md、Provider_Guide_v3.md。 */
const GUIDES = lazy(() => ([
  { href: '/docs/about', title: t("關於本計畫"), body: t("計畫完整名稱、研究目標、系統組成，以及計畫書預期與實測的對照。") },
  { href: '/docs/whitepaper', title: t("協議說明"), body: t("角色、時間線、簽名、帳本、爭議、Exit 與跨鏈入金的規則。") },
  { href: '/docs/api', title: t("API 參考"), body: t("Gateway 的端點、金額格式、錯誤碼與限流。") },
  { href: '/docs/audit', title: t("安全與審查"), body: t("已驗證的項目、內部審查紀錄、信任假設與已知限制。") },
  { href: '/docs/privacy', title: t("隱私說明"), body: t("公開的讀取端點、鏈上可推得的資訊，以及哪些資料需要本人簽名。") },
  { href: '/docs/changelog', title: t("更新紀錄"), body: t("協議、合約、後端與前端的主要里程碑。") },
]))

export default function DocsPage() {
  return (
    <>
      <DocsLayout
        title={t("文件")}
        description={t("x402 是面向 AI 代理與 API 服務的 USDC 微支付協議。這裡說明它如何運作，以及如何整合。")}
        toc={[
          { id: 'guides', label: t("指南") },
          { id: 'concepts', label: t("核心概念") },
          { id: 'integrate', label: t("整合方式") },
          { id: 'scope', label: t("協議範圍") },
        ]}
      >
        <DocSection id="guides" title={t("指南")}>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {GUIDES.map((guide) => (
              <Link key={guide.href} href={guide.href} className="card card-interactive group p-5">
                <p className="font-semibold text-ink">{guide.title}</p>
                <p className="mt-1 text-sm text-text-secondary">{guide.body}</p>
                <ArrowRight size={15} className="mt-3 text-text-muted transition-transform group-hover:translate-x-0.5" aria-hidden />
              </Link>
            ))}
          </div>
        </DocSection>

        <DocSection id="concepts" title={t("核心概念")}>
          <DocTable
            head={[t("名詞"), t("說明")]}
            rows={[
              ['Vault', t("鏈上的資金託管合約，只持有 USDC。使用者入金、供應商收款、出金與 Exit 都經過它。")],
              [t("支付憑證"), t("使用者對一個供應商簽署的圈存授權（上限、期限），由 Gateway 附署，表示這筆額度已在帳本上保留。供應商不需連線 Gateway 就能驗證。")],
              [t("用量回報"), t("供應商簽署的實際用量（不超過上限）。Gateway 接受後立即鏈下扣款，未用完的額度釋放。")],
              [t("逐筆結算"), t("Gateway 每小時把每張已結算的憑證逐筆送上鏈；Vault 逐筆驗證使用者、Gateway 與供應商三方簽名，並以憑證 ID 防止重複結算。")],
              [t("自行結算"), t("Gateway 停止服務時，供應商可在憑證到期後 4 小時內，用自己保存的證據直接上鏈結算。")],
              ['Exit', t("使用者或供應商不經 Gateway 簽名就能取回 Vault 中的資金：發起後等待挑戰期，再自行領取。")],
              [t("爭議"), t("使用者可在結算上鏈後 72 小時內，對該筆結算開爭議；需由錢包繳保證金。")],
            ]}
          />
        </DocSection>

        <DocSection id="integrate" title={t("整合方式")}>
          <p>
            <span className="font-medium text-ink">{t("AI 代理：")}</span>
            {tn(
              "參考實作 {0} 會自行完成發現供應商、詢價、補充餘額、取得憑證、呼叫與核對票根。合約位址取自代理自己的設定與鏈上資料，不採信 Gateway 的回應。",
              <Code>Backend/sdk/agent</Code>
            )}
          </p>
          <p>
            <span className="font-medium text-ink">{t("API 供應商：")}</span>
            {tn(
              "{0} 提供 Express 相容的付款中介層：沒有憑證時回 402、離線驗證憑證、按次計費並回簽票根，在期限前回報用量並保存結算證據；開啟 {1} 後會在寬限期結束後自動上鏈。",
              <Code>Backend/sdk/provider</Code>,
              <Code>autoSettle</Code>
            )}
          </p>
          <p>
            <span className="font-medium text-ink">{t("一般使用者：")}</span>{t("在本網站連接錢包、入金，並在帳戶總覽追蹤每張憑證的狀態。")}</p>
        </DocSection>

        <DocSection id="scope" title={t("協議範圍")}>
          <p>
            {t("x402 是純支付介面：只處理資金託管、支付憑證與結算，以及支付相關的爭議。資料傳輸、端對端加密與服務品質判定不屬於核心協議； 參考實作中的端對端加密只是示範，合約與 Gateway 都不依賴它。")}</p>
          <p>
            {t("目前部署在 Base Sepolia 測試網，只支援 USDC（6 位小數）與一般錢包（EOA），不支援智慧合約錢包的簽名。")}</p>
        </DocSection>
      </DocsLayout>
    </>
  )
}
