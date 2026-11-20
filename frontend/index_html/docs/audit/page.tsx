'use client'

import { t } from '@/libs/i18n'
import DocsLayout, { DocSection, DocTable } from '@/js/components/docs/DocsLayout'

/**
 * 安全與審查。依據：Backend/docs/X402_Interface_Design.md §15、System_Review_and_Plan.md、
 * IMPLEMENTATION_PROGRESS.md（各階段的獨立審查與測試證據）、Evaluation_Report.md §7～§8、Protocol_Spec_v3.md 的已知限制。
 */
export default function AuditPage() {
  return (
    <>
      <DocsLayout
        title={t("安全與審查")}
        description={t("已經驗證了什麼、怎麼驗證的，以及還沒有做到的部分。")}
        toc={[
          { id: 'status', label: t("審計狀態") },
          { id: 'reviews', label: t("內部審查") },
          { id: 'tests', label: t("測試證據") },
          { id: 'invariants', label: t("核心保證") },
          { id: 'limits', label: t("已知限制") },
        ]}
      >
        <DocSection id="status" title={t("審計狀態")}>
          <div className="rounded-[14px] bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-[inset_4px_0_0_rgb(var(--c-marigold))]">
            {t("合約尚未經第三方安全審計。目前為測試網部署，請勿存入有價值的資產。主網上線前須完成外部審計、timelock 治理與金鑰隔離。")}</div>
        </DocSection>

        <DocSection id="reviews" title={t("內部審查")}>
          <DocTable
            head={[t("時間"), t("範圍"), t("結果")]}
            rows={[
              ['2026-07', t("v2 合約與 Gateway 四輪審計"), t("發現並修復 15 個缺陷（F1～F15），含一個可掏空 Solver 合約的嚴重漏洞")],
              ['2026-10-01', t("架構複查"), t("發現 5 個設計缺陷（F16～F20）：結算未綁定使用者授權、憑證需共享金鑰、爭議賠付與期限等")],
              ['2026-10-03', t("後端與合約完整審查"), t("50 項發現與 40 個修正任務；F16～F20 在 v3 以逐筆三方簽名結算、ECDSA 憑證與爭議綁定結算紀錄修正")],
              ['2026-10-04', t("v3 實作的獨立審查"), t("9 項發現，已修正並補上回歸測試")],
              ['2026-10-04', t("跨鏈入金的獨立審查"), t("無 Critical／High；7 項 Medium 與數項 Low 已處理或列為限制")],
              ['2026-10-05', t("Gasless、Zap 與參考實作的獨立審查"), t("指出的問題已修正（例如手續費收款人綁定、代送出金需本人同意、部分成交整筆失敗）")],
            ]}
          />
          <p className="text-sm">{t("這些審查由專案內部進行，不能取代第三方審計。")}</p>
        </DocSection>

        <DocSection id="tests" title={t("測試證據")}>
          <DocTable
            head={[t("項目"), t("結果")]}
            rows={[
              [t("合約測試（forge test，含不變式）"), t("317 項通過（2026-11-02 的 CI）；另有 4 項略過，是對測試網真實 Uniswap、USDC、CCTP 的 fork 測試")],
              [t("後端整合測試（真實 anvil、PostgreSQL、Redis）"), t("175 項通過（2026-11-02 的 CI），涵蓋重送、並行、交易結果未知、重組、資料遺失與 Gateway 停機")],
              [t("Base Sepolia 驗收"), t("核心流程、跨鏈入金、Gasless、Zap、AI 代理閉環；每次結束時三方對帳無差異")],
              [t("需要真實等待的情境"), t("出金證明回收、供應商自行結算、圈存釋放、Exit、爭議自動結案，均在 2026-10-05 部署的舊版合約通過；2026-11-18 重新部署後已重跑出金證明回收與圈存釋放，其餘尚無紀錄")],
              [t("連續運轉"), t("測試網 14 小時：30 次三方對帳無差異；一次整機中斷後復原且無差異")],
            ]}
          />
        </DocSection>

        <DocSection id="invariants" title={t("核心保證")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("Vault 的所有帳戶餘額加國庫，等於 Vault 實際持有的 USDC（不變式測試）。")}</li>
            <li>{t("每一筆結算扣款都需要使用者授權、Gateway 圈存附署與供應商用量簽名；同一張憑證只能結算一次。")}</li>
            <li>{t("爭議只能針對已上鏈的結算，金額不超過實際付款。")}</li>
            <li>
              {t("Exit 與逐筆結算不受暫停影響；Gateway 停機時使用者與供應商仍能取回資金：使用者直接呼叫合約或使用本網站的 Exit 頁 （網站須在建置時釘選合約位址，否則重新整理後取不到位址），供應商以備份的證據自行結算。")}</li>
            <li>{t("周邊合約（Solver、Router）不持有任何 Vault 權限。")}</li>
          </ul>
        </DocSection>

        <DocSection id="limits" title={t("已知限制")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("測試網合約於 2026-11-18 重新部署，已包含 2026-10-27 的修正（Exit 釋放挑戰、雙簽補償與代送同意防重放）；其中 Exit 釋放挑戰與雙簽補償只有合約與整合測試，還沒有在測試網驗證。")}</li>
            <li>{t("測試網的合約管理者為單一錢包、沒有 timelock，可即時升級合約或變更設定。暫停（pause）不影響結算與 Exit，但管理者可以透過升級或改派角色阻斷它們。")}</li>
            <li>{t("跨鏈入金依賴 Circle CCTP 與其證明服務；Circle 停止服務時，在途的入金要等服務恢復。")}</li>
            <li>{t("供應商可能在階段二以不同金額結算（雙簽），可被舉證罰沒；補償領取（claimEquivocationCompensation）已隨 2026-11-18 的部署上鏈，但本網站還沒有入口。")}</li>
            <li>{t("Gateway 對供應商的曝險上限是風控，不是鏈上保證；鏈上延遲提領尚未實作。")}</li>
            <li>{t("告警目前只有結構化日誌，沒有接到實際的通知管道；連續運轉只測過 14 小時。")}</li>
            <li>{t("Email 登入使用 Privy 的嵌入式錢包；跨鏈入金、Zap 估價與 Gateway 停機時的讀鏈依賴公開 RPC。")}</li>
            <li>{t("網站建置時沒有釘選合約位址時，合約位址取自 Gateway；送出前只能在鏈上互相核對，擋不住整組被換掉的合約。")}</li>
            <li>{t("網站的錢包操作（入金、出金、Exit、爭議等）尚未以真實錢包完整驗收；測試網的驗證是以腳本與 SDK 完成。")}</li>
          </ul>
        </DocSection>
      </DocsLayout>
    </>
  )
}
