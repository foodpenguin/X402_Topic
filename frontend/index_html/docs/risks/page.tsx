'use client'

import { t, tn } from '@/libs/i18n'
import Link from 'next/link'
import type { ReactNode } from 'react'
import DocsLayout, { DocSection } from '@/js/components/docs/DocsLayout'
import ExitFallbackDiagram from '@/js/components/docs/diagrams/ExitFallbackDiagram'

/** 風險清單的一項：先一句短標題，再說明 */
function Risk({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li>
      <span className="block font-medium text-ink">{title}</span>
      {children}
    </li>
  )
}

/**
 * 測試與已知風險。依據：Backend/docs/Protocol_Spec_v3.md 的驗證範圍、威脅模型與不在保證範圍、治理、供應商風險、
 * 使用者保障與 Gateway 停機時的退路、外部依賴與已知限制；不變式取自 foundry/test/VaultInvariant.t.sol，
 * 撤銷委託的代送取自 foundry/src/Vault.sol（revokeMandate、revokeMandateFor）。
 */
export default function RisksPage() {
  return (
    <DocsLayout
      title={t("測試與已知風險")}
      description={t("目前做到哪裡、哪些事情還沒有保障，以及使用者與供應商各自要承擔什麼。")}
      toc={[
        { id: 'status', label: t("目前的狀態") },
        { id: 'key-points', label: t("最重要的兩件事") },
        { id: 'governance', label: t("管理者的權限") },
        { id: 'users', label: t("使用者的風險") },
        { id: 'providers', label: t("供應商的風險") },
        { id: 'gateway-down', label: t("Gateway 停擺時") },
        { id: 'dependencies', label: t("外部依賴") },
        { id: 'tests', label: t("有哪些測試") },
      ]}
    >
      <DocSection id="status" title={t("目前的狀態")}>
        <div className="rounded-[14px] bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-[inset_4px_0_0_rgb(var(--c-marigold))]">
          {t("Settle402 目前只部署在 Base Sepolia 測試網，尚未經第三方安全稽核。請勿存入有價值的資產。")}
        </div>
        <p>{t("已知限制：本網站的錢包操作（登入、簽名、送出交易）尚未以真實錢包完整驗收，可能還有沒發現的介面問題。請先用小額測試。")}</p>
        <p>{t("這個專案的設計目標是降低對營運方的信任依賴，並且在營運的 Gateway 不配合時，讓使用者與供應商仍有取回資金的路徑。這是目標，不是已經達成的保證：下面列出目前實際的前提與限制。")}</p>
        <p>
          {tn(
            "付款與資金的整體流程，以及附署（Gateway 在支付憑證上的加簽）、Exit（不經 Gateway、直接向合約取回餘額的退路）等名詞，見 {0}。",
            <Link href="/docs/overview" className="font-medium text-ink underline underline-offset-2">{t("認識 Settle402")}</Link>
          )}
        </p>
      </DocSection>

      <DocSection id="key-points" title={t("最重要的兩件事")}>
        <ol className="list-decimal space-y-3 pl-5">
          <li>
            <span className="block font-medium text-ink">{t("只簽你願意付的金額")}</span>
            {t("你簽出、尚未到期的憑證，供應商最多可以回報到你簽的上限。")}
          </li>
          <li>
            <span className="block font-medium text-ink">{t("Gateway 停擺時有 Exit")}</span>
            {tn(
              "使用者可以不經 Gateway，自己在鏈上發起 Exit 領回餘額，詳見 {0}。供應商要在 Gateway 正常時保存好結算證據。",
              <a href="#gateway-down" className="font-medium text-ink underline underline-offset-2">{t("Gateway 停擺時")}</a>
            )}
          </li>
        </ol>
      </DocSection>

      <DocSection id="governance" title={t("管理者的權限")}>
        <p>{t("測試網的合約由同一個錢包（單一管理者）控制，沒有延遲機制，也沒有多簽。這代表管理者可以：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("升級合約，或把合約的特殊權限交給任何地址；在測試網，這足以即時動用合約裡的全部資金。")}</li>
          <li>{t("更換 Gateway 的簽名金鑰（附署支付憑證、簽出金憑證都靠它），以及調整部分參數（例如 Exit 的等候期，只影響之後才發起的 Exit）。")}</li>
          <li>{t("暫停合約。暫停不會擋下付款結算與 Exit，但會擋一般出金與直接入金；管理者也可以透過升級擋下結算與 Exit。")}</li>
        </ul>
        <p>{t("爭議的最終判定者也是這位管理者；爭議中被罰沒的款項會進入國庫（Vault 裡存放手續費與罰沒款項的帳戶），而國庫同樣由管理者領取。供應商沒有回應，或仲裁者逾期不處理時，合約有不需要管理者的結案路徑。")}</p>
        <p>{t("主網上線前，這些權限需要改為延遲生效與多方治理。目前沒有這些機制，這是已揭露的信任前提。")}</p>
      </DocSection>

      <DocSection id="users" title={t("使用者的風險")}>
        <ul className="list-disc space-y-3 pl-5">
          <Risk title={t("只簽你願意付的金額")}>
            {t("Gateway 單獨不能扣你的款，每筆結算都需要你、Gateway 與供應商三方簽名。但你簽出、尚未到期的憑證，供應商最多可以回報到你簽的上限。")}
          </Risk>
          <Risk title={t("爭議不一定判得準")}>
            {t("協議看不到服務內容，只能依雙方提交的簽名與證據（以雜湊，也就是證據內容的數位指紋表示）判斷。供應商只要在證據期內提交證據，就能擋下自動退款，之後由管理者裁決。")}
            {" "}
            {t("提出爭議要先付保證金，金額較小時可能不划算。")}
          </Risk>
          <Risk title={t("沒有「公平交換」的保證")}>
            {t("供應商收到你的支付憑證後，可以不提供服務，損失上限是一次呼叫的價格。")}
          </Risk>
          <Risk title={t("讓 AI 代理自主付款")}>
            {t("你可以事先授權代理在一個額度內自己付款，稱為支出委託，不需要逐筆核准。最壞的損失是所有有效委託的額度總和。")}
            {" "}
            {t("發現異常時，先清空收款對象白名單（只有名單上的供應商能收款，清空後立即生效），再撤銷委託。")}
            {" "}
            {t("撤銷前已簽出的憑證，最久約 5 小時 10 分鐘內仍可能結算。算法：委託憑證最長 1 小時有效，加上到期後 4 小時的結算期限，再加撤銷後 10 分鐘的緩衝。")}
            {" "}
            {t("撤銷是一筆鏈上交易：由 Gateway 免費代送，或自己付 ETH 送出。Gateway 代送不能用、錢包裡又沒有 ETH 時，就無法撤銷，委託在鏈上會一直有效到期滿為止；這時先按「緊急停用」（只要簽名，不需要 ETH），讓代理不能再用這份委託付款給任何供應商。建議錢包保留少量 ETH。")}
          </Risk>
          <Risk title={t("用 exact 方式付款沒有保障")}>
            {t("若某個服務要求用標準的 exact 方式付款，款項會直接從你的錢包轉給收款方，不經 Vault，沒有 Exit，也不能提出爭議。")}
          </Risk>
          <Risk title={t("跨鏈入金要等 Circle")}>
            {t("跨鏈入金依賴 Circle 的跨鏈服務。Circle 暫停服務時，還在路上的款項要等恢復。")}
          </Risk>
          <Risk title={t("有些操作要自己付手續費")}>
            <ul className="mt-1 list-[circle] space-y-1 pl-5">
              <li>{t("Exit：你自己送的交易，需要錢包裡有少量 ETH。")}</li>
              <li>{t("提出爭議：你自己送的交易，需要少量 ETH，另外還需要錢包裡有 USDC 作為保證金。")}</li>
              <li>{t("撤銷委託：預設由 Gateway 免費代送；Gateway 代送不能用時要自己送出，需要 ETH。")}</li>
            </ul>
          </Risk>
          <Risk title={t("資料是公開的")}>
            {tn(
              "付款對象與金額，任何知道你錢包地址的人都查得到，詳見 {0}。",
              <Link href="/docs/privacy" className="font-medium text-ink underline underline-offset-2">{t("隱私說明")}</Link>
            )}
          </Risk>
        </ul>
      </DocSection>

      <DocSection id="providers" title={t("供應商的風險")}>
        <ul className="list-disc space-y-3 pl-5">
          <Risk title={t("額度保留只在 Gateway 的帳本")}>
            {t("鏈上沒有鎖定使用者的錢。結算時如果付款人的餘額不夠，那一筆會失敗，到期限後這筆應收款就消滅。你能依賴的是 Gateway 的附署（它在帳本上保留額度後加簽）與它的風控，不是鏈上的保證。")}
          </Risk>
          <Risk title={t("要在 Gateway 正常時保存結算證據")}>
            {t("Gateway 停擺時，你要靠自己保存的證據把款項送上鏈。憑證到期後 4 小時內必須完成；超過就不能再結算，應收款也就失去了。")}
          </Risk>
          <Risk title={t("同一張憑證只能簽一份用量回報")}>
            {t("對同一張憑證簽出兩份不同金額，任何人都能舉證，你的質押會被罰沒。多個程序處理同一個供應商地址時，要共用同一份紀錄。")}
          </Risk>
          <Risk title={t("結算後 72 小時內可能被爭議")}>
            {t("退款先扣你的可用餘額，不足再扣質押；爭議進行中，相關金額不能出金，也不能解除質押。")}
          </Risk>
          <Risk title={t("質押被罰沒到低於下限會被下架")}>
            {t("Gateway 不再簽發新憑證給你。目前沒有補質押的功能，要恢復只能取回質押後重新註冊。")}
          </Risk>
          <Risk title={t("曝險上限不是鏈上保證")}>
            {t("Gateway 以「質押乘以 10」限制你同時在途的金額，這是 Gateway 的風控。質押是你所有使用者共用的賠付池，不一定覆蓋得了全部在途金額。")}
          </Risk>
          <Risk title={t("永久無法上鏈的款項由你承擔")}>
            {t("確認永遠無法上鏈的項目，會從帳本沖銷，沒有人補貼。")}
          </Risk>
        </ul>
      </DocSection>

      <DocSection id="gateway-down" title={t("Gateway 停擺時")}>
        <ExitFallbackDiagram />
        <p>
          {t("Gateway 不可用或不配合時，鏈上仍有退路，而且不需要 Gateway 的任何服務。以下時間以測試網的參數計算。")}
        </p>
        <p className="font-medium text-ink">{t("使用者")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("發起 Exit，等候約 13 小時後自己領回餘額。領到的金額不會超過你申報的金額；Gateway 為了保留已簽出但尚未結算的款項，可以在等候期內提出挑戰，被挑戰的部分會暫時扣下。")}</li>
          <li>{t("入金在鏈上照常可用，但帳本要等 Gateway 恢復才會反映；停擺期間也無法取得新的出金憑證（Gateway 簽給你、讓 Vault 放行出金的簽名），也無法簽發新的支付憑證。")}</li>
          <li>{t("已取得、還沒過期的出金憑證，可以在一小時的有效期內自己送出。")}</li>
        </ul>
        <p className="font-medium text-ink">{t("供應商")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("用事先保存的證據自行送上鏈結算，最晚要在憑證到期後 4 小時內完成。到期後的前 2 小時是寬限期，這段時間結算需要 Gateway 另外簽名同意（結算附署）；Gateway 不可用時拿不到，只能等寬限期結束，在到期後第 2 到第 4 小時之間自己送出。")}</li>
          <li>{t("結算後再發起 Exit，約 13 小時後領回錢包。最壞的情況是憑證到期後 17 小時才收到款項。")}</li>
        </ul>
        <p>{t("前提是：你連得上區塊鏈的網路服務（節點）並有少量 ETH；管理者沒有改動合約規則；鏈本身與 USDC 的發行商正常。這些任何一項出問題，退路也會受影響。")}</p>
      </DocSection>

      <DocSection id="dependencies" title={t("外部依賴")}>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("USDC：唯一的資產。如果發行商凍結 Vault 的位址，轉出會失敗，Exit 也無法取回。")}</li>
          <li>{t("Base 與節點服務：鏈停止出塊時，所有鏈上退路都無法使用。")}</li>
          <li>{t("Circle 的跨鏈服務：只影響跨鏈入金，不影響已經入帳的餘額。")}</li>
          <li>{t("Uniswap：只影響換幣入金；失敗時整筆交易取消，不留下資金。")}</li>
          <li>{t("Privy：只影響 Email 登入與嵌入式錢包；也可以改用外部錢包。")}</li>
        </ul>
      </DocSection>

      <DocSection id="tests" title={t("有哪些測試")}>
        <p>{t("下列是專案自己做的自動化與測試網驗證，不是第三方稽核，也不代表沒有其他弱點。")}</p>
        <ul className="list-disc space-y-2 pl-5">
          <li>{t("合約測試：單元測試、隨機輸入的模糊測試，以及「不變式」測試，例如 Vault 內所有帳戶餘額、國庫與爭議保證金的總和，永遠等於它實際持有的 USDC。")}</li>
          <li>{t("後端整合測試：使用真實的本機鏈、PostgreSQL 與 Redis，涵蓋重複送出、並行、交易結果不明、區塊鏈重組、資料遺失與 Gateway 停機等情境。")}</li>
          <li>{t("測試網驗收：在 Base Sepolia 實際跑過入金、結算、出金、跨鏈入金、免 gas、換幣入金與 AI 代理付款，每次結束後核對鏈上、資料庫與快取三邊的餘額，沒有差異。")}</li>
        </ul>
        <p>{t("這些驗證是在較早的測試網部署上做的；合約之後有修改並重新部署，完整驗收尚未重跑。")}</p>
      </DocSection>
    </DocsLayout>
  )
}
