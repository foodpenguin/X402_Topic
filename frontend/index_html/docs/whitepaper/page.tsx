'use client'

import { t, tn } from '@/libs/i18n'
import DocsLayout, { Code, DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import SettlementTimeline from '@/js/components/docs/SettlementTimeline'

/**
 * 協議說明。依據：Backend/docs/Protocol_Spec_v3.md（§1～§18）、Backend/README.md、
 * Backend/agent-service/README.md 與 Backend/sdk/agent（AI 代理一節）。
 * 規則有變更時以 Protocol_Spec_v3.md 為準並同步本頁。
 */
export default function WhitepaperPage() {
  return (
    <>
      <DocsLayout
        title={t("協議說明")}
        description={t("x402 協議 v3 的運作規則：誰能做什麼、時間怎麼算、資金如何移動，以及 Gateway 不可用時的退路。")}
        toc={[
          { id: 'roles', label: t("角色與權限") },
          { id: 'timeline', label: t("時間線") },
          { id: 'signatures', label: t("簽名") },
          { id: 'ledger', label: t("帳本") },
          { id: 'dispute', label: t("爭議") },
          { id: 'exit', label: 'Exit' },
          { id: 'crosschain', label: t("跨鏈入金") },
          { id: 'gasless', label: t("Gasless 與 Zap") },
          { id: 'agent', label: t("AI 代理") },
          { id: 'provider', label: t("供應商整合") },
          { id: 'trust', label: t("信任假設") },
        ]}
      >
        <DocSection id="roles" title={t("角色與權限")}>
          <DocTable
            head={[t("角色"), t("可以做"), t("不能做"), t("失效時的退路")]}
            rows={[
              [t("使用者"), t("入金、簽授權、出金、爭議、Exit"), t("取回仍在結算期限內的應付款"), '—'],
              [t("供應商（已質押）"), t("驗證、回報用量、收款、自行結算"), t("收超過上限或未經附署的款項"), t("雙簽可被舉證罰沒")],
              [t("Gateway（附署金鑰）"), t("附署圈存與結算金額"), t("單獨扣款"), t("供應商自行結算；使用者 Exit")],
              [t("Gateway（出金金鑰）"), t("簽出金證明（受鏈上餘額限制）"), t("動用他人餘額"), 'Exit'],
              [t("代送者（任何人）"), t("代付 gas 送出已簽名的結算"), t("更改金額或對象"), t("無特權")],
              [t("管理者（治理）"), t("升級、設定參數、暫停入出金、仲裁"), t("以暫停（pause）擋下結算或 Exit"), t("沒有協議層的退路：可透過升級或改派角色阻斷結算與 Exit；測試網為單一錢包、無 timelock（已揭露）")],
            ]}
          />
        </DocSection>

        <DocSection id="timeline" title={t("時間線")}>
          <p>{t("以憑證到期時間 E 為基準（憑證最長有效 1 小時）：")}</p>
          <SettlementTimeline />
          <p>
            {t("用量為 0 的回報是合法的：鏈下全額釋放，不送上鏈。沒有回報的圈存會保留到結算期限，因為供應商在期限前都可能合法上鏈。")}</p>
        </DocSection>

        <DocSection id="signatures" title={t("簽名")}>
          <p>
            {t("所有簽名都是 EIP-712，domain 綁定 chainId 與 Vault 合約位址，不能跨鏈或跨部署重放。對外的唯一識別是憑證 ID（bytes32）。")}</p>
          <DocTable
            head={[t("型別"), t("簽署者"), t("用途")]}
            rows={[
              [<Code key="a">LockAuthorization</Code>, t("使用者；Gateway 對同一份內容附署"), t("圈存授權：供應商、上限、到期時間")],
              [<Code key="b">UsageReport</Code>, t("供應商"), t("實際用量（不超過上限）")],
              [<Code key="c">SettlementAttestation</Code>, 'Gateway', t("階段一上鏈所需的結算附署")],
              [<Code key="d">WithdrawRequest</Code>, t("帳戶本人"), t("申請出金；代送出金時也作為本人同意")],
              [<Code key="e">WithdrawProof</Code>, t("Gateway 出金金鑰"), t("Vault 驗證後放款，每個帳戶的 nonce 只能用一次")],
              [<Code key="f">ProviderProfile</Code>, t("供應商本人"), t("商家資料（名稱、說明、參考單價、官網）；只存在 Gateway，合約不驗證，內容未經審核")],
            ]}
          />
        </DocSection>

        <DocSection id="ledger" title={t("帳本")}>
          <p>
            {t("鏈下帳本以 PostgreSQL 為權威，每個資金效果都有唯一操作鍵，重送、重放或區塊重組都不會重複入帳。Redis 只是可重建的快取； 鏈上資產以鏈上為準。每個帳戶的鏈上餘額等於：")}</p>
          <p className="rounded-[12px] bg-surface-subtle px-4 py-3 font-mono text-sm text-ink">{t("鏈上餘額 ＝ 可用 ＋ 圈存中 ＋ 已結算待上鏈 ＋ 出金處理中")}</p>
          <p>
            {t("入帳只來自 Vault 的入金事件，且要等區塊達到 L2 的 safe finality。資料有缺口時，受影響帳戶的簽發與出金會暫停，而不是顯示不確定的餘額。")}</p>
        </DocSection>

        <DocSection id="dispute" title={t("爭議")}>
          <p>
            {t("只能對鏈上已存在的逐筆結算開爭議，時限為上鏈後 72 小時，爭議金額不超過實際付款。保證金為 0.1 USDC 與爭議金額 10% 之中較大者， 由錢包支付。理由限於可客觀判斷的「收費超過」與「未交付服務」；協議看不到服務內容，不判斷服務品質。")}</p>
          <DocTable
            head={[t("結案方式"), t("條件"), t("結果")]}
            rows={[
              [t("自動結案"), t("證據期滿、供應商未回應（任何人可觸發）"), t("全額退款，退還保證金")],
              [t("仲裁"), t("管理者裁決（沒有截止時間，結案前都可以）"), t("依裁決退款；駁回時保證金歸供應商")],
              [t("仲裁逾時"), t("供應商已回應，仲裁超過 7 天未裁決"), t("不退款，退還保證金")],
            ]}
          />
          <p>{t("退款先由供應商的 Vault 餘額支付，不足由質押補足；爭議期間只保留被爭議的金額，其餘仍可提領。")}</p>
        </DocSection>

        <DocSection id="exit" title="Exit">
          <p>
            {t("Exit 讓使用者與供應商不經 Gateway 簽名就能取回資金：發起時申報金額（不超過可用餘額），等待憑證有效期加挑戰期（12 小時～7 天）後自行領取。 挑戰期一定長於結算的 4 小時期限，所以發起前簽出的憑證都能在領取前結清，不會被帶走。Exit 與逐筆結算都不受暫停影響。")}</p>
        </DocSection>

        <DocSection id="crosschain" title={t("跨鏈入金")}>
          <p>
            {t("使用者在來源鏈（目前為 Ethereum Sepolia）以 Circle CCTP V2 燒毀 USDC，受益人寫在燒毀訊息裡，任何人都不能更改。之後有兩種入帳方式：")}</p>
          <DocTable
            head={[t("方式"), t("說明"), t("實測（中位數）")]}
            rows={[
              [t("Solver 墊付"), t("白名單 Solver 確認來源鏈交易後，先以自己的流動性入帳；之後由 Circle 鑄出的款項取回"), t("33 秒到 Vault")],
              [t("Circle 標準"), t("等 Circle 出具證明後直接入帳，不收 Solver 價差"), t("約 16 分鐘")],
              [t("Circle 快速轉帳"), t("Circle 收取快速轉帳費用，證明較快"), t("24 秒到 Vault")],
            ]}
          />
          <p>{t("Solver 合約不持有任何 Vault 權限，入帳一律經公開的入金函式。Gateway 停止服務時，使用者可向 Circle 取得證明後自行完成入帳。")}</p>
        </DocSection>

        <DocSection id="gasless" title={t("Gasless 與 Zap")}>
          <p>
            <span className="font-medium text-ink">{t("Gasless：")}</span>{t("使用者只簽 USDC 的轉帳授權（EIP-3009），由沒有任何鏈上特權的代送者送出交易， 手續費寫在簽名裡、從金額中扣除；代送者改動任何條件都會讓簽名失效。出金可由 Gateway 免費代送，款項只會付給帳戶本人。")}</p>
          <p>
            <span className="font-medium text-ink">{t("Zap：")}</span>{t("一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC 後入金（同鏈）或跨鏈燒毀； 交易由使用者自己送出，Gateway 只提供報價。Vault 仍只持有 USDC。")}</p>
          <p className="text-sm text-text-muted">
            {t("這兩項功能已在測試網以 API 與 SDK 驗證。本網站的入金頁提供同鏈與跨鏈的 Gasless 與 Zap、出金頁提供免費代送；網站的錢包流程尚未以真實錢包完整驗收。 Zap 送出前會以建置時釘選的 QuoterV2 在瀏覽器獨立估價，核對最少收到的金額；沒有釘選時正式建置停用 Zap。")}</p>
        </DocSection>

        <DocSection id="agent" title={t("AI 代理")}>
          <p>{t("協議不區分人與代理：付款的帳戶都是一般帳戶（EOA），餘額放在 Vault。代理有兩種做法，差別在誰持有私鑰、誰簽付款授權。")}</p>
          <DocTable
            head={[t("做法"), t("給誰用"), t("付款怎麼授權")]}
            rows={[
              [t("無頭代理 SDK（Backend/sdk/agent）"), t("自己寫程式的代理"), t("代理持有自己的私鑰，自己簽圈存授權與每次呼叫的 Voucher；從鏈上找供應商、詢價、圈存、呼叫、核對供應商簽的票根，餘額不足時依預算政策補充")],
              [t("Claude 代理（Backend/agent-service）"), t("Claude（claude.ai、Claude Desktop、Claude Code）"), t("營運方代管的 MCP server，服務不持有你的私鑰：Claude 提出付款請求，你在主控台用錢包簽名核准；也可以設定支出委託，讓它在額度內自行付款")],
            ]}
          />
          <p>
            <span className="font-medium text-ink">{t("Claude 代理：")}</span>{t("在主控台的「Claude 代理」頁以錢包登入，把連接器網址加到 Claude，並在授權頁同意連線。Claude 呼叫付費服務時，請求會出現在「待簽付款」頁，顯示供應商、價格與圈存上限；你簽名後才付款。預設的憑證只用一次，圈存上限等於單次價格。常用的收款對象可以加進白名單，核准時就不用再勾選確認。")}</p>
          <p>
            <span className="font-medium text-ink">{t("自主付款：")}</span>{t("想讓 Claude 不用逐筆簽名，可以用外部錢包（Email 登入的錢包不行）簽一份支出委託，由合約強制單張上限、總額與期限，再簽一份政策限定可付的供應商與單價，並把某個連線設為自主。服務會另外持有一把只能開新憑證的委派金鑰；不符合條件時退回逐筆簽名，exact 付款永遠要逐筆簽名。")}</p>
          <p>{t("要停用：在「Claude 代理」頁關閉連線的自主付款、撤銷連線，或撤銷委託。撤銷委託發生在鏈上，撤銷前已簽發而仍在期限內的憑證之後仍會結算。服務停機時，可以用自己的錢包撤銷，或匯出簽好的撤銷交給任何人送出。")}</p>
          <p className="text-sm text-text-muted">{t("委派金鑰加密存放在營運方的資料庫，主機被入侵時可能被取走，最壞損失是委託的總額。無頭代理的預算上限是程式的設定，不是鏈上限制。鏈上結算不核對 Voucher，供應商最多可以回報到每張憑證的圈存上限，所以實際上限是圈存上限與委託額度，而不是已付金額。以上以後端與合約的自動測試驗證；以真實的 Claude 與錢包走完整流程前，請先在測試網以小額確認。")}</p>
        </DocSection>

        <DocSection id="provider" title={t("供應商整合")}>
          <ol className="list-decimal space-y-2 pl-5">
            <li>{t("對 Registry 授權並質押 USDC（不低於最低質押），呼叫")} <Code>registerProvider</Code>{t("；不需人工審核。")}</li>
            <li>{t("收到憑證時離線驗證：使用者簽名、Gateway 附署者是否有效（直接讀鏈上 Vault）、收款人是自己、未到期且未結算。")}</li>
            <li>{t("服務完成後簽")} <Code>UsageReport</Code>  {t("回報，並立刻保存回應中的結算證據。同一張憑證只能簽一個金額。")}</li>
            <li>{t("Gateway 每小時上鏈後，收入計入 Vault 餘額，可申請出金；Gateway 不可用時改用 Exit。")}</li>
            <li>{tn("Gateway 不可用時，以保存的證據自行結算：在本網站的「結算證據」頁讀入證據檔，或使用 {0}。到期後 2 小時內需要結算附署，之後的 2 小時不需要；再晚就不能結算。", <Code>Backend/scripts/provider-settle.js</Code>)}</li>
          </ol>
          <p>
            {t("Gateway 對每個供應商設有曝險上限（尚未上鏈的應收不超過質押的倍數），這是風控而非鏈上保證。 期限內始終無法上鏈的款項由供應商承擔。")}</p>
        </DocSection>

        <DocSection id="trust" title={t("信任假設")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{t("測試網的合約管理者為單一錢包、沒有 timelock，可即時升級合約與變更設定。主網須部署 timelock，延遲至少為 Exit 窗口加結算寬限。")}</li>
            <li>{t("出金在正常情況下需要 Gateway 的出金簽名；Gateway 拒絕時以 Exit 取回。")}</li>
            <li>{t("跨鏈入金依賴 Circle 的 CCTP 合約與證明服務。")}</li>
            <li>{t("支付憑證是持有者憑證：被截取者可在上限與期限內使用，需以 TLS 傳輸；會話協議可進一步防止冒用，但屬於參考實作。")}</li>
            <li>{t("代理的預算上限是代理機器上程式的設定，不是鏈上限制：代理的程式或主機被入侵時，最多損失代理在 Vault 的餘額與錢包裡的資金。")}</li>
          </ul>
        </DocSection>
      </DocsLayout>
    </>
  )
}
