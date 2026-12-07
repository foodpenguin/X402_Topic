'use client'

import { t, tn } from '@/libs/i18n'
import Link from 'next/link'
import DocsLayout, { DocSection } from '@/js/components/docs/DocsLayout'
import FundsDiagram from '@/js/components/docs/diagrams/FundsDiagram'

/**
 * 測試與已知風險。依據：Backend/docs/Protocol_Spec_v3.md §0.1（驗證範圍）、§0.6（威脅模型與「不在保證範圍」）、
 * §0.7（治理）、§0.9（供應商風險）、§0.10／§0.10.1（使用者保障、Gateway 停機）、§0.14（外部依賴）、§0.15（已知限制）。
 */
export default function RisksPage() {
  return (
    <DocsLayout
      title={t("測試與已知風險")}
      description={t("目前做到哪裡、哪些事情還沒有保障，以及使用者與供應商各自要承擔什麼。")}
      toc={[
        { id: 'status', label: t("目前的狀態") },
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
            "付款與資金的整體流程見 {0}。",
            <Link href="/docs/overview" className="font-medium text-ink underline underline-offset-2">{t("認識 Settle402")}</Link>
          )}
        </p>
      </DocSection>

      <DocSection id="governance" title={t("管理者的權限")}>
        <p>{t("測試網的合約由同一個錢包（單一管理者）控制，沒有延遲機制，也沒有多簽。這代表管理者可以：")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("升級合約，或把合約的特殊權限交給任何地址；在測試網，這足以即時動用合約裡的全部資金。")}</li>
          <li>{t("更換 Gateway 簽署憑證與出金憑證用的金鑰，以及調整部分參數（例如 Exit 的等候期，只影響之後才發起的 Exit）。")}</li>
          <li>{t("暫停合約。暫停不會擋下付款結算與 Exit，但會擋一般出金與直接入金；管理者也可以透過升級擋下結算與 Exit。")}</li>
        </ul>
        <p>{t("爭議的最終判定者也是這位管理者；爭議中被罰沒的款項會進入國庫，而國庫同樣由管理者領取。供應商沒有回應，或仲裁者逾期不處理時，合約有不需要管理者的結案路徑。")}</p>
        <p>{t("主網上線前，這些權限需要改為延遲生效與多方治理。目前沒有這些機制，這是已揭露的信任前提。")}</p>
      </DocSection>

      <DocSection id="users" title={t("使用者的風險")}>
        <ul className="list-disc space-y-2.5 pl-5">
          <li>
            <span className="font-medium text-ink">{t("簽出去的額度")}</span>
            {t("：Gateway 單獨不能扣你的款，每筆結算都需要你、Gateway 與供應商三方簽名。但你簽出、尚未到期的憑證，供應商最多可以回報到你簽的上限，所以請只簽你願意付的金額。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("爭議不一定判得準")}</span>
            {t("：協議看不到服務內容，只能依雙方提交的簽名與證據雜湊判斷。供應商只要在證據期內提交證據，就能擋下自動退款，之後由管理者裁決。提出爭議要先付押金，金額較小時可能不划算。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("沒有「公平交換」的保證")}</span>
            {t("：供應商收到你的付款票據後，可以不提供服務，損失上限是一次呼叫的價格。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("讓 AI 代理自主付款")}</span>
            {t("：你設定的額度內，代理不需要逐筆核准，最壞的損失是所有有效委託的額度總和。發現異常時，先清空允許清單（立即生效），再撤銷委託；撤銷後額度範圍內的憑證最久約 5 小時仍可能結算。")}
          </li>
          <li>
            <span className="font-medium text-ink">exact</span>
            {t("：若某個服務要求用標準的 exact 方式付款，款項會直接從你的錢包轉給收款方，不經 Vault，沒有 Exit，也不能提出爭議。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("跨鏈入金")}</span>
            {t("：依賴 Circle 的跨鏈服務。Circle 暫停服務時，還在路上的款項要等恢復。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("自己付手續費")}</span>
            {t("：Exit、撤銷委託與提出爭議都是你自己送的交易，需要少量 ETH；提出爭議還需要錢包裡有 USDC 作為押金。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("資料是公開的")}</span>
            {tn(
              "：付款對象與金額，任何知道你錢包地址的人都查得到，詳見 {0}。",
              <Link href="/docs/privacy" className="font-medium text-ink underline underline-offset-2">{t("隱私說明")}</Link>
            )}
          </li>
        </ul>
      </DocSection>

      <DocSection id="providers" title={t("供應商的風險")}>
        <ul className="list-disc space-y-2.5 pl-5">
          <li>
            <span className="font-medium text-ink">{t("額度保留只在 Gateway 的帳本")}</span>
            {t("：鏈上沒有鎖定使用者的錢。結算時，如果付款人的餘額不夠，那一筆會失敗，到期限後這筆應收款就消滅。你能依賴的是 Gateway 的附署與它的風控，不是鏈上的保證。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("要在 Gateway 正常時保存結算證據")}</span>
            {t("：Gateway 停擺時，你要靠自己保存的證據把款項送上鏈。憑證到期後 4 小時內必須完成；超過就不能再結算，應收款也就失去了。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("同一張憑證只能簽一份用量回報")}</span>
            {t("：對同一張憑證簽出兩份不同金額，任何人都能舉證，你的質押會被罰沒。多個程序處理同一個供應商地址時，要共用同一份紀錄。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("被爭議時的退款")}</span>
            {t("：結算上鏈後 72 小時內都可能被提出爭議。退款先扣你的可用餘額，不足再扣質押；爭議進行中，相關金額不能出金，也不能解除質押。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("質押被罰沒到低於下限會被下架")}</span>
            {t("：Gateway 不再簽發新憑證給你。目前沒有補質押的功能，要恢復只能取回質押後重新註冊。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("曝險上限不是鏈上保證")}</span>
            {t("：Gateway 以「質押乘以 10」限制你同時在途的金額，這是 Gateway 的風控；質押是你所有使用者共用的賠付池，覆蓋不了全部在途金額。")}
          </li>
          <li>
            <span className="font-medium text-ink">{t("永久無法上鏈的款項由你承擔")}</span>
            {t("：確認永遠無法上鏈的項目，會從帳本沖銷，沒有人補貼。")}
          </li>
        </ul>
      </DocSection>

      <DocSection id="gateway-down" title={t("Gateway 停擺時")}>
        <FundsDiagram />
        <p>
          {t("Gateway 不可用或不配合時，鏈上仍有退路，而且不需要 Gateway 的任何服務。以下時間以測試網的參數計算。")}
        </p>
        <p className="font-medium text-ink">{t("使用者")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("發起 Exit，等候約 13 小時後自己領回餘額。領到的金額不會超過你申報的金額；Gateway 為了保留已簽出但尚未結算的款項，可以在等候期內提出挑戰，被挑戰的部分會暫時扣下。")}</li>
          <li>{t("入金在鏈上照常可用，但帳本要等 Gateway 恢復才會反映；停擺期間也無法取得新的出金憑證、簽發新憑證。")}</li>
          <li>{t("已取得、還沒過期的出金憑證，可以在一小時的有效期內自己送出。")}</li>
        </ul>
        <p className="font-medium text-ink">{t("供應商")}</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("用事先保存的證據自行送上鏈結算，最晚在憑證到期後 4 小時前完成；手上沒有 Gateway 的結算附署時，只能在到期後 2 小時到 4 小時之間送出。")}</li>
          <li>{t("結算後再發起 Exit，約 13 小時後領回錢包。最壞的情況是憑證到期後 17 小時才收到款項。")}</li>
        </ul>
        <p>{t("前提是：你有可用的節點連線與少量 ETH；管理者沒有改動合約規則；鏈本身與 USDC 的發行商正常。這些任何一項出問題，退路也會受影響。")}</p>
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
          <li>{t("合約測試：單元測試、隨機輸入的模糊測試，以及「不變式」測試，例如 Vault 內所有帳戶餘額加國庫，永遠等於它實際持有的 USDC。")}</li>
          <li>{t("後端整合測試：使用真實的本機鏈、PostgreSQL 與 Redis，涵蓋重複送出、並行、交易結果不明、區塊鏈重組、資料遺失與 Gateway 停機等情境。")}</li>
          <li>{t("簽名測試：合約與後端用同一組測試向量交叉比對，確認各自算出的簽名內容一致。")}</li>
          <li>{t("威脅對照：整理出 21 項威脅，每一項都對應到驗證它的測試。")}</li>
          <li>{t("測試網驗收：在 Base Sepolia 實際跑過入金、結算、出金、跨鏈入金、免 gas、換幣入金與 AI 代理付款，每次結束後核對鏈上、資料庫與快取三邊的餘額，沒有差異。")}</li>
          <li>{t("連續運轉：測試網上連續跑了約 14 小時，流量很低，驗證的是長時間運作的正確性，不是承載能力。")}</li>
        </ul>
        <p>{t("這些驗證是在較早的測試網部署上做的；合約之後有修改並重新部署，完整驗收尚未重跑。")}</p>
      </DocSection>
    </DocsLayout>
  )
}
