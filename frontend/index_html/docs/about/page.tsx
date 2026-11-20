'use client'

import { t } from '@/libs/i18n'
import DocsLayout, { DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import { brand, project } from '@/lang/zh-TW'

/**
 * 關於本計畫：完整的計畫名稱、Settle402 與 x402 的關係、研究目標、系統組成，
 * 以及計畫書預期與實測結果的對照。
 * 依據：AGENTS.md（產品定位與範圍）、Backend/docs/Protocol_Spec_v3.md、Backend/docs/Evaluation_Report.md §1。
 */
export default function AboutPage() {
  return (
    <DocsLayout
      title={t("關於本計畫")}
      description={t("{0}（{1}）是這個研究計畫的產品原型；支付協議沿用 x402。", brand.name, brand.tagline)}
      toc={[
        { id: 'project', label: t("計畫名稱") },
        { id: 'goals', label: t("研究目標") },
        { id: 'system', label: t("系統組成") },
        { id: 'results', label: t("預期與實測") },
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
        <p>{t("以三項設計原則回答「AI 代理如何在大量、小額的 API 呼叫上付款」：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            <span className="font-medium text-ink">{t("純支付介面")}</span>{t("：協議只處理鏈上資金託管與結算、鏈下支付憑證與用量結算，以及支付爭議；服務內容與資料傳輸由交易雙方自行處理。")}</li>
          <li>
            <span className="font-medium text-ink">{t("無須許可加入")}</span>{t("：供應商依規則質押即可上架，使用者依規則入金即可消費，不需要人工審批或白名單；簽發憑證仍需 Gateway 附署，跨鏈入金的墊付走白名單 Solver。")}</li>
          <li>
            <span className="font-medium text-ink">{t("降低信任依賴")}</span>{t("：Gateway 不配合或不可用時，使用者以鏈上退出（Exit）、供應商以自存證據自行結算，仍能取回應得的資金。")}</li>
        </ul>
        <p className="text-sm text-text-muted">{t("這些是設計目標；目前的授權模型、治理權限與外部依賴見「安全與審查」。")}</p>
      </DocSection>

      <DocSection id="system" title={t("系統組成")}>
        <DocTable
          head={[t("元件"), t("職責")]}
          rows={[
            [t("Vault 與周邊合約（Base Sepolia）"), t("USDC 託管、逐筆授權結算、出金、Exit、爭議與供應商質押；入金周邊合約（Router、Solver）對 Vault 沒有任何角色")],
            ['Gateway', t("簽發與附署支付憑證、鏈下帳本（PostgreSQL 為權威）、每小時逐筆送鏈、出金憑證、Gasless 代送")],
            ['Indexer', t("依 safe 區塊鏡像鏈上事件並套用到帳本；有缺口時停止受影響帳戶的資金操作")],
            [t("跨鏈入金"), t("Ethereum Sepolia → Base Sepolia，Circle CCTP V2 加白名單 Solver 墊付")],
            [t("參考實作"), t("無頭代理與 Provider middleware（Backend/sdk）、點對點會話協議與 E2EE 最小示範")],
            [t("主控台（本網站）"), t("餘額、支付憑證、鏈上活動、入出金、Exit、爭議、供應商註冊與證據備份")],
          ]}
        />
      </DocSection>

      <DocSection id="results" title={t("計畫書預期與實測")}>
        <p>{t("以下摘自評估報告（2026-10）。樣本數不大，適合判斷量級與方向，不是服務水準承諾。")}</p>
        <DocTable
          head={[t("計畫書的預期"), t("實測"), t("結論")]}
          rows={[
            [t("服務驗證延遲在 1 秒內"), t("取得憑證後每次呼叫：Base Sepolia 中位數 15.2 ms（p95 21.0 ms）"), t("達成")],
            [t("跨鏈入金 10 秒內可用"), t("Solver 墊付：燒毀上鏈到 Vault 入帳中位數 33 秒；比 Circle 標準路徑快約 30 倍"), t("未達成（來源鏈出塊 12 秒）")],
            [t("批次結算節省 90% 以上 gas"), t("每張憑證結算約 87k～135k gas；節省來自一張憑證涵蓋多次呼叫"), t("有條件成立（約 14～22 次以上呼叫）")],
            [t("逐筆鏈上支付不適合高頻呼叫"), t("逐筆鏈上支付每次 1.1～6 秒；直連 15～190 ms"), t("成立")],
            [t("直連可水平擴展"), t("每張憑證涵蓋 100 次呼叫時，Gateway 可支撐的呼叫量約為線上驗證的 42 倍"), t("成立（每張只用 1 次時較差）")],
          ]}
        />
      </DocSection>

      <DocSection id="status" title={t("目前階段")}>
        <p>
          {t("測試網合約於 2026-11-18 重新部署，已包含 2026-10-27 的修正，細節見「安全與審查」。")}{' '}
          {t("Base Sepolia 測試網部署，合約治理為單一管理者、沒有 timelock（已揭露的信任假設），尚未經第三方安全審計。 主網需先完成 timelock、外部審計與升級治理門檻。請勿存入有價值的資產。")}</p>
      </DocSection>
    </DocsLayout>
  )
}
