'use client'

import { t, tn } from '@/libs/i18n'
import Link from 'next/link'
import DocsLayout, { DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import { brand, project } from '@/lang/zh-TW'

/**
 * 關於本計畫：計畫名稱、研究目標、系統組成，以及計畫書預期與實測的對照。
 * 數字取自 Backend/docs/Evaluation_Report.md（結論摘要、各項實驗與運轉紀錄）與 Backend/experiments/。
 */
export default function AboutPage() {
  return (
    <DocsLayout
      title={t("關於本計畫")}
      description={t("{0}（{1}）是這個研究計畫做出來的產品原型；付款以 x402（HTTP 402 付款）為基礎，另自訂了批次結算方式，也支援標準的 exact 方式。", brand.name, brand.tagline)}
      toc={[
        { id: 'project', label: t("計畫名稱") },
        { id: 'goals', label: t("研究目標") },
        { id: 'system', label: t("系統組成") },
        { id: 'results', label: t("目標與實測") },
        { id: 'status', label: t("目前階段") },
      ]}
    >
      <DocSection id="project" title={t("計畫名稱")}>
        <div className="border-l-4 border-ink pl-4">
          <p className="text-base font-medium leading-relaxed text-ink">{project.primary}</p>
          <p className="mt-1 text-sm leading-relaxed text-text-muted">{project.secondary}</p>
        </div>
      </DocSection>

      <DocSection id="goals" title={t("研究目標")}>
        <p>{t("這個計畫想回答一個問題：AI 代理要大量、小額地呼叫 API，錢該怎麼付？設計上有三個原則：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            <span className="font-medium text-ink">{t("只做付款")}</span>
            {t("：只處理資金保管、付款授權、結算與付款爭議。服務的內容與資料傳輸，由使用者和供應商自己處理。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("自由加入")}</span>
            {t("：供應商質押就能上架，使用者入金就能使用，不需要人工審核或白名單。不過簽發付款憑證仍需要 Gateway 簽名背書（附署），跨鏈入金的墊付則由白名單內的 Solver（先墊錢給你的業者）負責。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("降低對營運方的依賴")}</span>
            {tn(
              "：Gateway 停擺或不配合時，使用者可以用 Exit 取回餘額（Exit 是不經 Gateway、直接向合約申請的退路，見 {0}），供應商可以用自己保存的證據自行結算。",
              <Link href="/docs/overview#funds" className="font-medium text-ink underline underline-offset-2">{t("錢放在哪裡")}</Link>
            )}
          </li>
        </ul>
        <p className="text-sm text-text-muted">
          {tn(
            "這些是設計目標，不是已經完全達成的保證；目前實際的限制見 {0}。",
            <Link href="/docs/risks" className="font-medium text-ink underline underline-offset-2">{t("測試與已知風險")}</Link>
          )}
        </p>
      </DocSection>

      <DocSection id="system" title={t("系統組成")}>
        <DocTable
          head={[t("元件"), t("做什麼")]}
          rows={[
            [t("鏈上合約"), t("Base Sepolia 上的 Vault 保管 USDC，並處理結算、出金、Exit、爭議與供應商質押。入金與跨鏈用的輔助合約，對 Vault 沒有任何特殊權限。")],
            ['Gateway', t("簽發與附署付款憑證、記帳、每小時把結算送上鏈、簽出金憑證，並為使用者代送免 gas 的交易。")],
            ['Indexer', t("讀取鏈上事件並更新帳本的程式。資料有缺口時，會停止受影響帳戶的資金操作。")],
            [t("跨鏈入金"), t("從 Ethereum Sepolia 或 Arbitrum Sepolia 的 USDC 存入 Base Sepolia，使用 Circle 的跨鏈服務，並可由白名單內的 Solver（先墊錢給你的業者）先墊付。")],
            [t("參考實作"), t("給 AI 代理與 API 供應商使用的程式範例（付款中介層、無頭代理），以及點對點加密會話的最小示範。")],
            [t("主控台（本網站）"), t("查餘額、看支付憑證與鏈上活動、入金、出金、Exit、爭議、供應商註冊與證據備份。")],
          ]}
        />
      </DocSection>

      <DocSection id="results" title={t("原本的目標與實測")}>
        <p>{t("下表是計畫書訂下的目標，與在測試網與本機實際量到的結果。樣本數不大，適合看量級與方向，不是服務水準的承諾。")}</p>
        <DocTable
          head={[t("原本的目標"), t("實測"), t("結論")]}
          rows={[
            [t("服務驗證延遲在 1 秒內"), t("拿到憑證之後，每次呼叫在 Base Sepolia 測試網的中位數是 15.2 毫秒（95% 的呼叫在 21.0 毫秒內）。取得憑證的第一次呼叫較慢，測試網約 0.57 秒，且不含入金的等待。"), t("達成")],
            [t("跨鏈入金 10 秒內可用"), t("Ethereum Sepolia 到 Base Sepolia，每種路徑 10 筆。由 Solver 墊付時，從來源鏈燒毀上鏈到 Vault 入帳的中位數是 33 秒，約比 Circle 標準路徑快 30 倍；但等來源鏈（12 秒出塊）的確認就超過 10 秒，Gateway 帳本又要再過約 2.5 分鐘才能使用（網路較慢時可能更久）。"), t("未達成")],
            [t("批次結算節省 90% 以上的 gas"), t("每張憑證的結算約 87,000～135,000 gas，比一筆 USDC 轉帳（62,159 gas）還高；節省來自一張憑證涵蓋多次呼叫。要讓每次呼叫的成本比逐筆轉帳低 90%，一張憑證要涵蓋約 14 次（同一對帳戶）到 22 次（各不相同的帳戶）以上的呼叫；只涵蓋 1～2 次時反而更貴。"), t("有條件成立")],
            [t("逐筆鏈上支付不適合高頻呼叫"), t("逐筆鏈上付款每次要 1.1～1.4 秒（出塊 2 秒）或約 6 秒（出塊 12 秒）；Settle402 的直連呼叫是 15～190 毫秒（本機加上模擬網路延遲，與 Base Sepolia 實測）。"), t("成立")],
            [t("可以水平擴展"), t("本機實驗：每張憑證涵蓋 100 次呼叫時，Gateway 能支撐的呼叫量約是「每次都線上驗證」做法的 42 倍；每張憑證只用 1 次時則比較差。"), t("成立")],
          ]}
        />
        <p className="text-sm text-text-muted">{t("「成立」「達成」只代表這組實驗的結果，不代表上線後的服務水準。這些數字量測於 2026 年 10 月的測試網部署與本機環境；之後合約有修改並重新部署，量測沒有重跑。每筆結果的原始資料與腳本，在專案的評估實驗目錄與評估報告裡。")}</p>
      </DocSection>

      <DocSection id="status" title={t("目前階段")}>
        <p>{t("Settle402 目前只部署在 Base Sepolia 測試網。合約由單一管理者控制、沒有延遲機制，也還沒有經過第三方安全稽核；主網上線前需要先補上這些。請勿存入有價值的資產。")}</p>
      </DocSection>
    </DocsLayout>
  )
}
