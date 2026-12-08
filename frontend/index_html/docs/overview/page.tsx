'use client'

import { t, tn } from '@/libs/i18n'
import Link from 'next/link'
import DocsLayout, { DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import PaymentFlowDiagram from '@/js/components/docs/diagrams/PaymentFlowDiagram'
import FundsDiagram from '@/js/components/docs/diagrams/FundsDiagram'

/**
 * 認識 Settle402。依據：Backend/docs/Protocol_Spec_v3.md 的摘要、費用表與 Gateway 停機時的退路；
 * 費用的預設值取自 Backend/src/core/config.js（gasless、withdraw、macaroon），測試網值取自 foundry/deployments/84532*.json；
 * 跨鏈入金費用另見 Protocol_Spec_v3.md 的跨鏈入金章節與前端 deposit/CrossChainDeposit.tsx（Circle 費用上限）。
 */
export default function OverviewPage() {
  return (
    <DocsLayout
      title={t("認識 Settle402")}
      description={t("給 AI 代理與 API 服務用的 USDC 小額付款。這一篇說明它是什麼、一次付款怎麼完成、錢放在哪裡，以及會收哪些費用。")}
      toc={[
        { id: 'what', label: t("這是什麼") },
        { id: 'terms', label: t("幾個名詞") },
        { id: 'problem', label: t("解決什麼問題") },
        { id: 'flow', label: t("一次付款怎麼完成") },
        { id: 'funds', label: t("錢放在哪裡") },
        { id: 'fees', label: t("費用") },
        { id: 'testnet', label: t("目前是測試網") },
      ]}
    >
      <DocSection id="what" title={t("這是什麼")}>
        <p>{t("Settle402 是一套付款服務：你（或你的 AI 代理）先把 USDC 存進鏈上的保管合約，之後呼叫 API 服務時，用簽名授權一筆額度來付款。服務供應商做完事，回報實際用了多少，款項就從你的餘額記給供應商。")}</p>
        <p>
          {tn(
            "它只處理錢：授權、付款、結算、爭議，以及把資金取回。直接呼叫供應商時，你呼叫的 API 內容和回傳的資料只在你和供應商之間往來，Gateway 與合約看不到，也不保存；透過代管的代理服務呼叫時例外，見 {0}。",
            <Link href="/docs/privacy" className="font-medium text-ink underline underline-offset-2">{t("隱私說明")}</Link>
          )}
        </p>
        <p>{t("USDC 是價值對應美元的穩定幣（1 USDC 約等於 1 美元）。測試網是用沒有價值的測試幣練習的區塊鏈網路；Settle402 目前只部署在其中一個，叫 Base Sepolia。")}</p>
      </DocSection>

      <DocSection id="terms" title={t("幾個名詞")}>
        <p>{t("後面會用到這些詞，先用白話說明。最常用的是下面四個，其餘的先掃過就好，用到時再回來查。")}</p>
        <DocTable
          head={[t("最常用的名詞"), t("意思")]}
          rows={[
            ['Vault', t("鏈上的保管合約，只持有 USDC。入金、結算、出金與 Exit 都經過它。")],
            ['Gateway', t("Settle402 營運的服務：簽發付款憑證、記帳、每小時把結算送上鏈、簽出金憑證。")],
            [t("附署"), t("Gateway 在你簽的授權上加簽，表示這筆額度已經在帳本上保留。")],
            [t("圈存"), t("Gateway 在帳本上先把授權的上限保留起來，避免同一筆錢被重複授權；鏈上的錢沒有移動。")],
          ]}
        />
        <details className="rounded-[14px] bg-surface-muted px-4 py-3 text-sm text-text-secondary">
          <summary className="cursor-pointer select-none font-medium text-ink">{t("其他名詞：支付憑證、出金憑證、結算、Exit、爭議、質押、Solver")}</summary>
          <div className="mt-3">
            <DocTable
              head={[t("名詞"), t("意思")]}
              rows={[
                [t("支付憑證"), t("你簽的付款授權（供應商、上限、有效時間）加上 Gateway 的附署。供應商憑它確認這筆額度已被保留。")],
                [t("出金憑證"), t("Gateway 簽給你、讓 Vault 放行一筆出金的簽名。")],
                [t("結算"), t("供應商回報實際用量後，由 Gateway 送上鏈，從你的餘額扣款、記給供應商。")],
                ['Exit', t("不經 Gateway、直接向合約取回餘額的退路。")],
                [t("爭議"), t("結算上鏈後 72 小時內，你可以對那一筆提出爭議。協議看不到服務內容，判定只能依雙方提交的證據。")],
                [t("質押"), t("供應商註冊時放進 Vault 的 USDC。供應商被判退款或罰沒時，用來賠付使用者；由該供應商的所有使用者共用，不一定足以涵蓋全部損失。")],
                ['Solver', t("跨鏈入金時，先把錢墊付給你、事後再向跨鏈服務領回的白名單業者。")],
              ]}
            />
          </div>
        </details>
      </DocSection>

      <DocSection id="problem" title={t("解決什麼問題")}>
        <p>{t("AI 代理常常要在短時間內呼叫很多次 API，每次只花一點點錢。如果每次呼叫都付一筆鏈上交易，要等區塊確認、手續費也不划算；如果改成先儲值給平台，錢和帳都在平台手上。")}</p>
        <p>
          {tn(
            "Settle402 的做法是：錢放在鏈上，付款先用簽名授權，呼叫過程不需要鏈上交易；供應商回報用量後，再批次送上鏈結算。如果營運的 Gateway 服務停擺，你仍然可以直接向合約取回資金（前提與限制見 {0}）。",
            <Link href="/docs/risks" className="font-medium text-ink underline underline-offset-2">{t("測試與已知風險")}</Link>
          )}
        </p>
        <p>{t("一張授權涵蓋越多次呼叫，平均每次的鏈上成本越低；只呼叫一兩次時，直接轉帳反而比較便宜。")}</p>
      </DocSection>

      <DocSection id="flow" title={t("一次付款怎麼完成")}>
        <PaymentFlowDiagram />
        <ol className="list-decimal space-y-2 pl-5">
          <li>{t("入金：把 USDC 存進鏈上的 Vault 合約，餘額記在你的錢包地址名下。")}</li>
          <li>{t("授權：你（或你設定好的 AI 代理）對某個供應商簽一份付款授權，包含最高可花金額與有效時間；Gateway 在帳本上保留這筆額度並附署。這份授權加上附署，就是「支付憑證」，預設 10 分鐘內有效。")}</li>
          <li>{t("呼叫：把憑證交給供應商。供應商自己檢查簽名與鏈上狀態，不必每次呼叫都問 Gateway；通過後提供服務。")}</li>
          <li>{t("回報：供應商在期限內簽署並回報實際用量，沒用完的額度會釋放回你的餘額。用量為 0 的憑證不會上鏈。")}</li>
          <li>{t("結算：Gateway 約每小時把回報批次送上鏈，Vault 逐筆驗證你、Gateway、供應商三方的簽名後，從你的餘額扣款、記給供應商。同一張憑證在鏈上只會結算一次。")}</li>
          <li>{t("出金：供應商的收入與你沒花完的餘額，都能提回自己的錢包。")}</li>
        </ol>
        <p className="text-sm text-text-muted">{t("任何鏈上動作（入金、結算）都要等區塊被網路視為足夠穩定（稱為 safe）後，Gateway 才會更新帳本。所以入金後通常要等幾分鐘才能付款，網路較慢時可能更久。")}</p>
      </DocSection>

      <DocSection id="funds" title={t("錢放在哪裡")}>
        <FundsDiagram />
        <p>{t("所有資金都在鏈上的 Vault 合約裡，而且只有 USDC。Gateway 不持有你的資金，它只持有簽名與支付手續費用的金鑰。")}</p>
        <p className="font-medium text-ink">{t("存進去的方式")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("同鏈入金：從錢包直接存入，需要少量 ETH 付手續費。")}</li>
          <li>{t("免 gas 入金：簽一份授權，由 Gateway 代為送出交易，手續費從入金金額扣。")}</li>
          <li>{t("跨鏈入金：從 Ethereum Sepolia 或 Arbitrum Sepolia 的 USDC 存入 Base Sepolia。")}</li>
          <li>{t("換幣入金：把其他代幣換成 USDC 再存入，一筆交易完成。")}</li>
        </ul>
        <p className="font-medium text-ink">{t("拿回來的方式")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("出金：在主控台申請，Gateway 簽出出金憑證後代你送出；免費，最低 1 USDC。你也可以自己拿出金憑證送出交易。")}</li>
          <li>
            <span className="font-medium text-ink">Exit</span>
            {t("：Gateway 停擺或不配合時的退路。你直接向合約申請退出，等候期結束後自己領回，不需要 Gateway 的簽名。測試網約需等 13 小時，領取需要少量 ETH。")}
          </li>
          <li>{t("供應商：收入也記在 Vault。Gateway 停擺時，供應商用事先保存的結算證據（付款憑證與用量回報的簽名）自行送上鏈，再用 Exit 領回。")}</li>
        </ul>
        <p>
          {tn(
            "合約由單一管理者控制，這是目前已知的信任前提；細節見 {0}。",
            <Link href="/docs/risks" className="font-medium text-ink underline underline-offset-2">{t("測試與已知風險")}</Link>
          )}
        </p>
      </DocSection>

      <DocSection id="fees" title={t("費用")}>
        <p>
          {tn(
            "下列是測試網目前的設定。金額單位都是 USDC；實際金額以各操作畫面顯示為準，各種入金方式的差別見 {0}。日後上線的收費不一定相同。",
            <Link href="/docs/guide#deposit" className="font-medium text-ink underline underline-offset-2">{t("使用者教學的入金")}</Link>
          )}
        </p>
        <DocTable
          head={[t("項目"), t("費用"), t("說明")]}
          rows={[
            [t("同鏈入金"), t("無協議費"), t("你自己付鏈上手續費（ETH）。")],
            [t("免 gas 入金"), t("至少 0.01 USDC"), t("手續費由你在簽名時同意，從入金金額扣除；扣完後至少要有 0.1 USDC。免 gas 的跨鏈入金，手續費至少 0.05 USDC。")],
            [t("跨鏈入金（Solver 墊付）"), t("約 0.3%"), t("0.10% 平台費加 0.20% 的 Solver 價差，不含來源鏈的手續費（你自己付）。")],
            [t("跨鏈入金（不經 Solver）"), t("0.1% 起"), t("0.10% 平台費；選「Circle 快速轉帳」時另收 Circle 的費用，畫面限制在金額的 0.25% 以內，標準轉帳沒有這筆。")],
            [t("換幣入金"), t("Uniswap 池費"), t("依交易路徑為 0.01%～1%，Settle402 不另收費。成交不完整時整筆交易會失敗，不會留下資金。")],
            [t("付款結算"), t("0%"), t("測試網的結算費設為 0；合約允許的上限是 10%。結算上鏈的手續費由 Gateway 補貼。")],
            [t("出金"), t("無"), t("最低 1 USDC。由 Gateway 代送時免費；自己送出則付鏈上手續費。")],
            [t("Exit"), t("無協議費"), t("需要自己付兩筆交易的鏈上手續費。")],
            [t("提出爭議"), t("保證金"), t("保證金是 0.1 USDC 或爭議金額的 10%，取較大者；它不是手續費，依結案結果退還或歸供應商。")],
            [t("供應商質押"), t("至少 10 USDC"), t("供應商註冊時要質押。質押是被判退款或罰沒時用來賠付使用者的資金，由該供應商的所有使用者共用，不一定足以涵蓋全部損失。")],
          ]}
        />
      </DocSection>

      <DocSection id="testnet" title={t("目前是測試網")}>
        <div className="rounded-[14px] bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-[inset_4px_0_0_rgb(var(--c-marigold))]">
          {t("Settle402 目前只部署在 Base Sepolia 測試網，尚未經第三方安全稽核。請勿存入有價值的資產。")}
        </div>
        <p>
          {tn(
            "想知道限制在哪裡、哪些風險要自己承擔，請看 {0}。",
            <Link href="/docs/risks" className="font-medium text-ink underline underline-offset-2">{t("測試與已知風險")}</Link>
          )}
        </p>
      </DocSection>
    </DocsLayout>
  )
}
