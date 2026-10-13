import PageShell from '@/js/components/PageShell'
import DocsLayout, { Code, DocSection, DocTable } from '@/js/components/docs/DocsLayout'

/**
 * 協議說明。依據：Backend/docs/Protocol_Spec_v3.md（§1～§14）、Provider_Guide_v3.md、AGENTS.md（D1～D22）。
 * 規則有變更時以 Protocol_Spec_v3.md 為準並同步本頁。
 */
export default function WhitepaperPage() {
  return (
    <PageShell>
      <DocsLayout
        title="協議說明"
        description="x402 協議 v3 的運作規則：誰能做什麼、時間怎麼算、資金如何移動，以及 Gateway 不可用時的退路。"
        toc={[
          { id: 'roles', label: '角色與權限' },
          { id: 'timeline', label: '時間線' },
          { id: 'signatures', label: '簽名' },
          { id: 'ledger', label: '帳本' },
          { id: 'dispute', label: '爭議' },
          { id: 'exit', label: 'Exit' },
          { id: 'crosschain', label: '跨鏈入金' },
          { id: 'gasless', label: 'Gasless 與 Zap' },
          { id: 'provider', label: '供應商整合' },
          { id: 'trust', label: '信任假設' },
        ]}
      >
        <DocSection id="roles" title="角色與權限">
          <DocTable
            head={['角色', '可以做', '不能做', '失效時的退路']}
            rows={[
              ['使用者', '入金、簽署圈存授權、出金、開爭議、Exit', '取回已授權且仍在結算期限內的應付款', '—'],
              ['供應商（已質押）', '驗證憑證、回報用量、領取收入、回應爭議、寬限期後自行結算', '收取超過上限或未經使用者與 Gateway 附署的款項', '同一張憑證簽兩個金額可被任何人舉證罰沒'],
              ['Gateway 附署金鑰', '對圈存與結算金額附署', '單獨扣款：每筆結算仍需使用者與供應商簽名', '供應商寬限期後自行結算；使用者以 Exit 取回'],
              ['Gateway 出金金鑰', '簽出金證明，金額受鏈上可用餘額限制', '動用他人餘額', 'Exit'],
              ['結算代送者（任何人）', '代付 gas 送出已簽名的結算', '更改金額或對象', '無特權'],
              ['管理者（治理）', '升級、設定附署者與參數、暫停入出金、仲裁', '暫停逐筆結算或 Exit', '測試網為單一錢包、無 timelock：屬已揭露的信任假設'],
            ]}
          />
        </DocSection>

        <DocSection id="timeline" title="時間線">
          <p>以憑證到期時間 E 為基準（憑證最長有效 1 小時）：</p>
          <DocTable
            head={['時間', '規則']}
            rows={[
              ['E 之前', '憑證有效，供應商可以提供服務'],
              ['E ～ E＋15 分鐘', '回報寬限：Gateway 仍接受用量回報，接受後回傳結算附署與完整證據'],
              ['E ～ E＋2 小時', '階段一：上鏈結算需附 Gateway 的結算附署，任何人都能代送'],
              ['E＋2 ～ E＋4 小時', '階段二：不需結算附署，供應商可用自己保存的證據直接上鏈'],
              ['E＋4 小時之後', '不能再結算；沒有結算紀錄的圈存全額釋放'],
            ]}
          />
          <p>
            用量為 0 的回報是合法的：鏈下全額釋放，不送上鏈。沒有回報的圈存會保留到結算期限，因為供應商在期限前都可能合法上鏈。
          </p>
        </DocSection>

        <DocSection id="signatures" title="簽名">
          <p>
            所有簽名都是 EIP-712，domain 綁定 chainId 與 Vault 合約位址，不能跨鏈或跨部署重放。對外的唯一識別是憑證 ID（bytes32）。
          </p>
          <DocTable
            head={['型別', '簽署者', '用途']}
            rows={[
              [<Code key="a">LockAuthorization</Code>, '使用者；Gateway 對同一份內容附署', '圈存授權：供應商、上限、到期時間'],
              [<Code key="b">UsageReport</Code>, '供應商', '實際用量（不超過上限）'],
              [<Code key="c">SettlementAttestation</Code>, 'Gateway', '階段一上鏈所需的結算附署'],
              [<Code key="d">WithdrawRequest</Code>, '帳戶本人', '申請出金；代送出金時也作為本人同意'],
              [<Code key="e">WithdrawProof</Code>, 'Gateway 出金金鑰', 'Vault 驗證後放款，每個帳戶的 nonce 只能用一次'],
            ]}
          />
        </DocSection>

        <DocSection id="ledger" title="帳本">
          <p>
            鏈下帳本以 PostgreSQL 為權威，每個資金效果都有唯一操作鍵，重送、重放或區塊重組都不會重複入帳。Redis 只是可重建的快取；
            鏈上資產以鏈上為準。每個帳戶的鏈上餘額等於：
          </p>
          <p className="rounded-lg bg-surface-subtle px-4 py-3 font-mono text-sm text-ink">鏈上餘額 ＝ 可用 ＋ 圈存中 ＋ 已結算待上鏈 ＋ 出金處理中</p>
          <p>
            入帳只來自 Vault 的入金事件，且要等區塊達到 L2 的 safe finality。資料有缺口時，受影響帳戶的簽發與出金會暫停，而不是顯示不確定的餘額。
          </p>
        </DocSection>

        <DocSection id="dispute" title="爭議">
          <p>
            只能對鏈上已存在的逐筆結算開爭議，時限為上鏈後 72 小時，爭議金額不超過實際付款。保證金為 0.1 USDC 與爭議金額 10% 之中較大者，
            由錢包支付。理由限於可客觀判斷的「收費超過」與「未交付服務」；協議看不到服務內容，不判斷服務品質。
          </p>
          <DocTable
            head={['結案方式', '條件', '結果']}
            rows={[
              ['自動結案', '證據期滿、供應商未回應（任何人可觸發）', '全額退款，退還保證金'],
              ['仲裁', '管理者在期限內裁決', '依裁決退款；駁回時保證金歸供應商'],
              ['仲裁逾時', '供應商已回應，仲裁超過 7 天未裁決', '不退款，退還保證金'],
            ]}
          />
          <p>退款先由供應商的 Vault 餘額支付，不足由質押補足；爭議期間只保留被爭議的金額，其餘仍可提領。</p>
        </DocSection>

        <DocSection id="exit" title="Exit">
          <p>
            Exit 讓使用者與供應商不經 Gateway 簽名就能取回資金：發起時申報金額（不超過可用餘額），等待憑證有效期加挑戰期（12 小時～7 天）後自行領取。
            挑戰期一定長於結算的 4 小時期限，所以發起前簽出的憑證都能在領取前結清，不會被帶走。Exit 與逐筆結算都不受暫停影響。
          </p>
        </DocSection>

        <DocSection id="crosschain" title="跨鏈入金">
          <p>
            使用者在來源鏈（目前為 Ethereum Sepolia）以 Circle CCTP V2 燒毀 USDC，受益人寫在燒毀訊息裡，任何人都不能更改。之後有兩種入帳方式：
          </p>
          <DocTable
            head={['方式', '說明', '實測（中位數）']}
            rows={[
              ['Solver 墊付', '白名單 Solver 確認來源鏈交易後，先以自己的流動性入帳；之後由 Circle 鑄出的款項取回', '33 秒到 Vault'],
              ['Circle 標準', '等 Circle 出具證明後直接入帳，不收 Solver 價差', '約 16 分鐘'],
              ['Circle 快速轉帳', 'Circle 收取快速轉帳費用，證明較快', '24 秒到 Vault'],
            ]}
          />
          <p>Solver 合約不持有任何 Vault 權限，入帳一律經公開的入金函式。Gateway 停止服務時，使用者可向 Circle 取得證明後自行完成入帳。</p>
        </DocSection>

        <DocSection id="gasless" title="Gasless 與 Zap">
          <p>
            <span className="font-medium text-ink">Gasless：</span>使用者只簽 USDC 的轉帳授權（EIP-3009），由沒有任何鏈上特權的代送者送出交易，
            手續費寫在簽名裡、從金額中扣除；代送者改動任何條件都會讓簽名失效。出金可由 Gateway 免費代送，款項只會付給帳戶本人。
          </p>
          <p>
            <span className="font-medium text-ink">Zap：</span>一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC 後入金（同鏈）或跨鏈燒毀；
            交易由使用者自己送出，Gateway 只提供報價。Vault 仍只持有 USDC。
          </p>
          <p className="text-sm text-text-muted">這兩項功能已在測試網以 API 與 SDK 驗證，本網站尚未提供操作頁面。</p>
        </DocSection>

        <DocSection id="provider" title="供應商整合">
          <ol className="list-decimal space-y-2 pl-5">
            <li>對 Registry 授權並質押 USDC（不低於最低質押），呼叫 <Code>registerProvider</Code>；不需人工審核。</li>
            <li>收到憑證時離線驗證：使用者簽名、Gateway 附署者是否有效（直接讀鏈上 Vault）、收款人是自己、未到期且未結算。</li>
            <li>服務完成後簽 <Code>UsageReport</Code> 回報，並立刻保存回應中的結算證據。同一張憑證只能簽一個金額。</li>
            <li>Gateway 每小時上鏈後，收入計入 Vault 餘額，可申請出金；Gateway 不可用時改用 Exit。</li>
          </ol>
          <p>
            Gateway 對每個供應商設有曝險上限（尚未上鏈的應收不超過質押的倍數），這是風控而非鏈上保證。
            期限內始終無法上鏈的款項由供應商承擔（D22）。
          </p>
        </DocSection>

        <DocSection id="trust" title="信任假設">
          <ul className="list-disc space-y-2 pl-5">
            <li>測試網的合約管理者為單一錢包、沒有 timelock，可即時升級合約與變更設定。主網須部署 timelock，延遲至少為 Exit 窗口加結算寬限。</li>
            <li>出金在正常情況下需要 Gateway 的出金簽名；Gateway 拒絕時以 Exit 取回。</li>
            <li>跨鏈入金依賴 Circle 的 CCTP 合約與證明服務。</li>
            <li>支付憑證是持有者憑證：被截取者可在上限與期限內使用，需以 TLS 傳輸；會話協議可進一步防止冒用，但屬於參考實作。</li>
          </ul>
        </DocSection>
      </DocsLayout>
    </PageShell>
  )
}
