import Link from 'next/link'
import { DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import BrandMark from '@/js/components/brand/BrandMark'
import { brand, project } from '@/lang/zh-TW'

/**
 * 關於本計畫：完整的計畫名稱、Settle402 與 x402 的關係、研究目標、系統組成，
 * 以及計畫書預期與實測結果的對照。
 * 依據：AGENTS.md（產品定位與範圍）、Backend/docs/Protocol_Spec_v3.md、Backend/docs/Evaluation_Report.md §1。
 */
export default function AboutPage() {
  return (
    <div className="page py-12 md:py-16">
      <header className="max-w-3xl space-y-6 border-b border-line pb-10">
        <BrandMark size="lg" withTagline />
        <div className="space-y-2">
          <p className="eyebrow">研究計畫</p>
          <h1 className="text-2xl font-semibold leading-snug tracking-tight text-ink md:text-3xl">{project.titleZh}</h1>
          <p className="text-base leading-relaxed text-text-secondary">{project.titleEn}</p>
        </div>
        <p className="text-[0.9375rem] leading-relaxed text-text-secondary">
          {brand.name}（{brand.tagline}）是這個研究計畫的產品原型：讓 AI 代理與 API 服務以 USDC 完成授權、付款、結算與資金取回。
          支付協議沿用 x402，{brand.name} 是建立在其上的結算服務、合約與介面的名稱。
        </p>
      </header>

      <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <article className="min-w-0 max-w-3xl">
          <DocSection id="goals" title="研究目標">
            <p>以三項設計原則回答「AI 代理如何在大量、小額的 API 呼叫上付款」：</p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <span className="font-medium text-ink">純支付介面</span>：協議只處理鏈上資金託管與結算、鏈下支付憑證與用量結算，以及支付爭議；服務內容與資料傳輸由交易雙方自行處理。
              </li>
              <li>
                <span className="font-medium text-ink">無須許可加入</span>：供應商依規則質押即可上架，使用者依規則入金即可消費，不需要人工審批或白名單。
              </li>
              <li>
                <span className="font-medium text-ink">降低信任依賴</span>：Gateway 不配合或不可用時，使用者以鏈上退出（Exit）、供應商以自存證據自行結算，仍能取回應得的資金。
              </li>
            </ul>
            <p className="text-sm text-text-muted">這些是設計目標；目前的授權模型、治理權限與外部依賴見「安全與審查」。</p>
          </DocSection>

          <DocSection id="system" title="系統組成">
            <DocTable
              head={['元件', '職責']}
              rows={[
                ['Vault 與周邊合約（Base Sepolia）', 'USDC 託管、逐筆授權結算、出金、Exit、爭議與供應商質押；入金周邊合約（Router、Solver）對 Vault 沒有任何角色'],
                ['Gateway', '簽發與附署支付憑證、鏈下帳本（PostgreSQL 為權威）、每小時逐筆送鏈、出金憑證、Gasless 代送'],
                ['Indexer', '依 safe 區塊鏡像鏈上事件並套用到帳本；有缺口時停止受影響帳戶的資金操作'],
                ['跨鏈入金', 'Ethereum Sepolia → Base Sepolia，Circle CCTP V2 加白名單 Solver 墊付'],
                ['參考實作', '無頭代理與 Provider middleware（Backend/sdk）、點對點會話協議與 E2EE 最小示範'],
                ['主控台（本網站）', '餘額、支付憑證、鏈上活動、入出金、Exit、爭議、供應商註冊與證據備份'],
              ]}
            />
          </DocSection>

          <DocSection id="results" title="計畫書預期與實測">
            <p>以下摘自評估報告（2026-10）。樣本數不大，適合判斷量級與方向，不是服務水準承諾。</p>
            <DocTable
              head={['計畫書的預期', '實測', '結論']}
              rows={[
                ['服務驗證延遲在 1 秒內', '取得憑證後每次呼叫：Base Sepolia 中位數 15.2 ms（p95 21.0 ms）', '達成'],
                ['跨鏈入金 10 秒內可用', 'Solver 墊付：燒毀上鏈到 Vault 入帳中位數 33 秒；比 Circle 標準路徑快約 30 倍', '未達成（來源鏈出塊 12 秒）'],
                ['批次結算節省 90% 以上 gas', '每張憑證結算約 87k～135k gas；節省來自一張憑證涵蓋多次呼叫', '有條件成立（約 14～22 次以上呼叫）'],
                ['逐筆鏈上支付不適合高頻呼叫', '逐筆鏈上支付每次 1.1～6 秒；直連 15～190 ms', '成立'],
                ['直連可水平擴展', '每張憑證涵蓋 100 次呼叫時，Gateway 可支撐的呼叫量約為線上驗證的 42 倍', '成立（每張只用 1 次時較差）'],
              ]}
            />
          </DocSection>

          <DocSection id="status" title="目前階段">
            <p>
              Base Sepolia 測試網部署，合約治理為單一管理者、沒有 timelock（已揭露的信任假設），尚未經第三方安全審計。
              主網需先完成 timelock、外部審計與升級治理門檻。請勿存入有價值的資產。
            </p>
          </DocSection>
        </article>

        <aside className="space-y-3 lg:sticky lg:top-20 lg:self-start">
          <p className="eyebrow">延伸閱讀</p>
          <ul className="space-y-2 text-sm">
            <li>
              <Link href="/docs/whitepaper" className="link">
                協議說明
              </Link>
            </li>
            <li>
              <Link href="/docs/api" className="link">
                API 參考
              </Link>
            </li>
            <li>
              <Link href="/docs/audit" className="link">
                安全與審查
              </Link>
            </li>
            <li>
              <Link href="/blog" className="link">
                更新紀錄
              </Link>
            </li>
            <li>
              <Link href="/dashboard" className="link">
                進入主控台
              </Link>
            </li>
          </ul>
        </aside>
      </div>
    </div>
  )
}
