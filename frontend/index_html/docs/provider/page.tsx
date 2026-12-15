'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { t, tn } from '@/libs/i18n'
import DocsLayout, { DocSection } from '@/js/components/docs/DocsLayout'
import ProviderJourneyDiagram from '@/js/components/docs/diagrams/ProviderJourneyDiagram'

/**
 * 成為供應商（公開簡介）。給想把自己的 API 拿來收費的人，白話說明能得到什麼、要準備什麼、怎麼註冊、收款與風險。
 * 依據：
 *   - 註冊欄位與解質押條件：js/components/provider-dashboard/ProviderSettingsView.tsx
 *   - 測試網最低質押：foundry/deployments/84532.json 的 params.minStake
 *   - 中介層與自行結算：Backend/sdk/provider/index.js（選項說明）、Backend/examples/provider-server.js
 *   - 結算期限：憑證到期後 2 小時寬限期需要 Gateway 附署，之後 2 小時供應商可自行送出（foundry/src/Vault.sol）
 *   - 同時在途金額上限：Backend/src/core/config.js 的 providerExposureMultiplier
 */
/** 提醒框：樣式與使用者教學頁的 Note 相同（info 是補充，warn 是要特別留意的事） */
function Note({ tone = 'info', title, children }: { tone?: 'info' | 'warn'; title?: string; children: ReactNode }) {
  const color = tone === 'warn' ? 'bg-amber-50 text-amber-900' : 'bg-surface-subtle text-text-secondary'
  return (
    <div className={`space-y-1.5 rounded-[12px] px-4 py-3 text-[0.9375rem] leading-relaxed ${color}`}>
      {title && <p className="font-semibold text-ink">{title}</p>}
      {children}
    </div>
  )
}

export default function ProviderDocsPage() {
  return (
    <DocsLayout
      title={t("成為供應商")}
      description={t("把你的 API 變成按次收費的服務：AI 代理付 USDC 呼叫，款項結算到你的帳戶，再提領到錢包。")}
      toc={[
        { id: 'journey', label: t("流程總覽") },
        { id: 'benefit', label: t("你會得到什麼") },
        { id: 'prepare', label: t("需要準備什麼") },
        { id: 'register', label: t("註冊與質押") },
        { id: 'integration', label: t("註冊後：接上付款中介層") },
        { id: 'earnings', label: t("收款與風險") },
        { id: 'next', label: t("下一步") },
      ]}
    >
      <DocSection id="journey" title={t("流程總覽")}>
        <ProviderJourneyDiagram />
      </DocSection>

      <DocSection id="benefit" title={t("你會得到什麼")}>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("AI 代理可以按次付費呼叫你的 API，不必先談合約、不必發帳號給對方。")}</li>
          <li>{t("款項是 USDC，由協議的鏈上 Vault 結算到你的帳戶，你再自己出金到錢包。")}</li>
          <li>{t("加入不需要人工審核：質押 USDC、填上服務端點，就會出現在供應商目錄。")}</li>
          <li>{t("質押多少，會影響你能收多少款：Gateway 會限制你同時在途（尚未結算）的金額，上限是質押乘以倍數（目前預設 10 倍）。超過上限時，新的付款會被拒絕。")}</li>
          <li>{t("你的 API 內容與資料直接在你和使用者之間往來，不經過 Settle402 的 Gateway；協議只處理付款。")}</li>
        </ul>
        <p className="text-sm text-text-muted">{t("目前只在 Base Sepolia 測試網運作，使用的是測試用 USDC，不是真實資金。")}</p>
      </DocSection>

      <DocSection id="prepare" title={t("需要準備什麼")}>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("一個你自己掌握私鑰的外部錢包（例如 MetaMask）：它同時是你的收款地址與質押帳戶。建議用專門收款的新地址。Email 登入的內建錢包不適合，原因見「註冊與質押」。")}</li>
          <li>{t("質押用的 USDC：質押是對使用者的擔保，最低金額以註冊頁顯示的為準（目前測試網是 10 USDC）。")}</li>
          <li>{t("少量 Base Sepolia 的 ETH，用來付註冊交易的手續費。")}</li>
          <li>{t("一個對外的 HTTPS API 服務：用 Node.js（22 以上）與 Express，把付款中介層掛在你的 API 前面。")}</li>
        </ul>
      </DocSection>

      <DocSection id="register" title={t("註冊與質押")}>
        <Note tone="warn" title={t("註冊前請先確認：你要拿得到這個錢包的私鑰")}>
          <p>{t("付款中介層會跑在你自己的伺服器上，要用註冊地址的私鑰替每筆票根與用量回報簽名。本網站的 Email 登入錢包（內建錢包）沒有提供匯出私鑰的功能。註冊頁不會擋你用它註冊，但之後你拿不到私鑰，中介層無法簽名，就收不到款。所以不建議這樣做，請用自己掌握私鑰的外部錢包（例如 MetaMask）來註冊。")}</p>
        </Note>
        <ol className="list-decimal space-y-2 pl-5">
          <li>{t("用要收款的錢包登入主控台，在左側選單點「成為供應商」。")}</li>
          <li>{t("填上服務端點（你的 API 網址，必須是 HTTPS）。OpenAPI 網址（API 說明文件的網址）與端對端加密用的公鑰可以留空。")}</li>
          <li>{t("填商家資料：名稱與說明必填，參考單價與官網選填。這些會公開顯示在供應商目錄。")}</li>
          <li>{t("輸入質押金額（不能低於註冊頁顯示的最低金額，目前測試網是 10 USDC），按「簽名、質押並註冊」，依序在錢包確認簽名，以及授權質押與註冊的交易。")}</li>
        </ol>
        <p>{t("交易確認後，你的地址會出現在供應商目錄，主控台也會多出供應商後台。")}</p>
        <p>{t("要退出時，在同一頁發起解除質押。發起後立刻停止接受新的付款，要同時符合下列條件才能取回質押：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("發起後已經過了 7 天的冷卻期。")}</li>
          <li>{t("沒有進行中的爭議。")}</li>
          <li>{t("最後一筆結算已經過了爭議窗口。")}</li>
        </ul>
      </DocSection>

      <DocSection id="integration" title={t("註冊後：接上付款中介層")}>
        <p>
          {tn(
            "付款中介層是裝在你的 API 前面的一小段程式：沒帶支付憑證的請求回 402 並告知價格，有憑證就驗證並計費，之後自動回報用量。註冊完成後，到主控台供應商後台的「{0}」下載，照教學一步一步接上；下載只開放給已註冊的供應商，需要用錢包簽名確認身分。",
            <Link key="link" href="/provider-dashboard/integration" className="underline underline-offset-2 hover:text-ink">{t("整合教學")}</Link>
          )}
        </p>
        <p>{t("最重要的兩件事：私鑰只放在你的伺服器上；定期備份結算證據（見下方「收款與風險」）。其餘設定都在整合教學裡。")}</p>
      </DocSection>

      <DocSection id="earnings" title={t("收款與風險")}>
        <h3 className="text-lg font-bold text-ink">{t("收入什麼時候入帳")}</h3>
        <p>{t("憑證到期前，中介層會回報這張憑證實際用了多少。Gateway 每小時把已回報的項目分批送上鏈結算，結算後收入進入你在 Vault 的餘額。")}</p>
        <h3 className="text-lg font-bold text-ink">{t("怎麼出金")}</h3>
        <p>
          {tn(
            "在供應商後台按「{0}」，到出金頁面簽名提領，款項就會轉到你的錢包。Gateway 沒有回應時，可以改用 Exit 從鏈上取回。",
            <Link key="withdraw" href="/withdraw?role=provider" className="underline underline-offset-2 hover:text-ink">{t("提領收益")}</Link>
          )}
        </p>
        <h3 className="text-lg font-bold text-ink">{t("要保存證據")}</h3>
        <p>{t("中介層會把每張憑證的結算證據存在你指定的資料夾。請定期備份這個資料夾；也可以在供應商後台按「備份結算證據」，到「結算證據」頁匯出。Gateway 停擺時，這些證據是你自己把收入送上鏈的唯一依據。")}</p>
        <p>{t("結算有期限，從憑證到期起算：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("前 2 小時是寬限期，結算需要 Gateway 的附署。")}</li>
          <li>{t("再 2 小時，不需要 Gateway，供應商可以自行送出；中介層的自動結算功能會替你送。")}</li>
          <li>{t("超過 4 小時還沒上鏈，款項可能無法結算（見下方風險）。")}</li>
        </ul>
        <h3 className="text-lg font-bold text-ink">{t("接受 Claude 等代理的自主付款")}</h3>
        <p>{t("使用者可以事先設定額度，讓代理（例如 Claude）在額度內自動付款，這叫支出委託。要接受這種付款，需要在付款中介層開啟支援委託付款（設定見整合教學）。額度與撤銷在驗證之後仍可能改變，結算失敗的損失由供應商承擔。")}</p>
        <p>{t("另外把付款中介層的 paymentInfo 掛在服務網域根目錄的 /.well-known/settle402（服務端點帶路徑時，也可以掛在端點路徑底下）：Gateway 會定期讀取這份公開的付款設定，供應商目錄才會標示你接受自主付款。沒有掛的話，目錄只能依實際的委託收款紀錄標示。")}</p>
        <h3 className="text-lg font-bold text-ink">{t("可能發生的風險")}</h3>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("爭議退款：使用者可以在結算上鏈後的 72 小時內對該筆提出爭議。你要在期限內提交證據，沒有回應就可能被全額退款。")}</li>
          <li>{t("雙簽罰沒：對同一張憑證簽出兩個不同的用量金額，會被視為作弊，質押可能被罰沒。如果你的服務同時跑在多個程序或多台機器上，它們要共用同一份證據資料夾（設定見整合教學），否則可能無意間簽出兩個不同金額。")}</li>
          <li>{t("無法上鏈的款項：已回報的款項如果在結算期限（憑證到期後 4 小時）內一直無法上鏈（例如使用者的餘額不足），這筆收入會被沖銷，損失由供應商承擔。")}</li>
        </ul>
        <p className="text-sm text-text-muted">
          {tn(
            "更多說明見「{0}」。",
            <Link key="risks" href="/docs/risks" className="underline underline-offset-2 hover:text-ink">{t("測試與已知風險")}</Link>
          )}
        </p>
      </DocSection>

      <DocSection id="next" title={t("下一步")}>
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <Link href="/provider-dashboard/settings" className="font-medium text-ink underline underline-offset-2">{t("前往主控台註冊")}</Link>
          </li>
          <li>
            <Link href="/docs/overview" className="underline underline-offset-2 hover:text-ink">{t("認識 Settle402")}</Link>
            {t("：先看一次付費呼叫是怎麼完成的。")}
          </li>
          <li>
            <Link href="/docs/guide" className="underline underline-offset-2 hover:text-ink">{t("使用者教學")}</Link>
            {t("：了解付款的人是怎麼入金與授權的。")}
          </li>
        </ul>
      </DocSection>
    </DocsLayout>
  )
}
