'use client'

import { lazy, t, tn } from '@/libs/i18n'
import DocsLayout, { Code, CodeBlock, DocSection, DocTable } from '@/js/components/docs/DocsLayout'
import { CopyButton } from '@/js/components/ui/primitives'

/**
 * API 參考。依據：Backend/docs/Gateway_interface.yaml（OpenAPI 3.0，v3.0.0）。
 * 端點有變更時以 Gateway_interface.yaml 為準並同步本頁。
 */
type Endpoint = { method: 'GET' | 'POST'; path: string; desc: string; auth?: string }

const GROUPS: { id: string; title: string; note?: string; endpoints: Endpoint[] }[] = lazy(() => ([
  {
    id: 'meta',
    title: t("部署與狀態"),
    endpoints: [
      { method: 'GET', path: '/meta', desc: t("鏈、合約位址、協議參數與 Indexer 同步狀態") },
      { method: 'GET', path: '/health', desc: t("健康檢查") },
    ],
  },
  {
    id: 'credential',
    title: t("支付憑證"),
    endpoints: [
      { method: 'POST', path: '/auth/macaroon/prepare', desc: t("取得待簽的圈存授權（Gateway 配發憑證 ID，無資金效果）") },
      { method: 'POST', path: '/auth/macaroon', desc: t("以使用者簽名簽發憑證並圈存"), auth: t("LockAuthorization 簽名") },
      { method: 'POST', path: '/provider/report', desc: t("供應商回報實際用量；回應含完整結算證據"), auth: t("UsageReport 簽名") },
      { method: 'POST', path: '/provider/report/batch', desc: t("批次回報（1～50 筆，逐筆獨立處理）"), auth: t("UsageReport 簽名") },
      { method: 'GET', path: '/macaroons/{id}/evidence', desc: t("單張憑證的結算證據"), auth: t("AuthQuery 簽名（當事人）") },
      { method: 'GET', path: '/settlements/{id}', desc: t("結算狀態、鏈上紀錄與開爭議所需參數") },
    ],
  },
  {
    id: 'account',
    title: t("帳戶"),
    note: t("讀取端點皆為公開：內容是鏈上可得或可由鏈上推導的資料。"),
    endpoints: [
      { method: 'GET', path: '/user/{address}/balance', desc: t("可用、圈存、待上鏈、待出金與鏈上餘額") },
      { method: 'GET', path: '/user/{address}/macaroons', desc: t("使用者的憑證（可依 status 篩選）") },
      { method: 'GET', path: '/user/{address}/transactions', desc: t("鏈上活動：入金、結算、出金、Exit") },
      { method: 'GET', path: '/user/{address}/exit', desc: t("Exit 紀錄") },
      { method: 'POST', path: '/user/{address}/withdraw', desc: t("申請出金證明；relay=true 時由 Gateway 免費代送"), auth: t("WithdrawRequest 簽名") },
    ],
  },
  {
    id: 'provider',
    title: t("供應商"),
    endpoints: [
      { method: 'GET', path: '/providers', desc: t("已質押註冊的供應商，含商家資料；有商家資料者在前，其餘依質押額排序。q 依商家名稱搜尋（最多 60 字）") },
      { method: 'GET', path: '/providers/{address}', desc: t("單一供應商，含商家資料與供應商的簽名；未註冊回 404（40402）") },
      { method: 'GET', path: '/providers/{address}/profile', desc: t("現行商家資料與簽名；沒有資料時 profile 為 null，不是 404；不依賴 Indexer 鏡像") },
      { method: 'POST', path: '/providers/{address}/profile', desc: t("提交商家資料（名稱、說明、參考單價、官網）；版本必須是現行版本加 1，不合會回 409（40914）"), auth: t("ProviderProfile 簽名（供應商本人）") },
      { method: 'GET', path: '/provider/{address}/balance', desc: t("累計收益、待上鏈、可提領與爭議保留") },
      { method: 'GET', path: '/provider/{address}/macaroons', desc: t("供應商收到的憑證") },
      { method: 'GET', path: '/provider/{address}/evidence', desc: t("整批匯出自己的結算證據"), auth: t("AuthQuery 簽名") },
      { method: 'POST', path: '/provider/{address}/withdraw', desc: t("申請出金證明"), auth: t("WithdrawRequest 簽名") },
      { method: 'GET', path: '/disputes', desc: t("爭議清單（鏡像自鏈上事件）") },
      { method: 'GET', path: '/disputes/{id}', desc: t("單一爭議") },
    ],
  },
  {
    id: 'crosschain',
    title: t("跨鏈入金"),
    note: t("不經手資金、不要求簽名；入帳只來自 Vault 的入金事件。"),
    endpoints: [
      { method: 'GET', path: '/crosschain/config', desc: t("是否啟用、來源鏈、合約位址與費率") },
      { method: 'GET', path: '/crosschain/quote', desc: t("報價與燒毀交易需要的 maxFee、minFinalityThreshold") },
      { method: 'POST', path: '/crosschain/deposits', desc: t("以來源鏈交易雜湊登記入金") },
      { method: 'GET', path: '/crosschain/deposits/{id}', desc: t("單筆進度，含 Circle 的訊息與證明") },
      { method: 'GET', path: '/user/{address}/crosschain/deposits', desc: t("帳戶的跨鏈入金") },
    ],
  },
  {
    id: 'gasless',
    title: t("Gasless 與 Zap"),
    endpoints: [
      { method: 'GET', path: '/gasless/config', desc: t("代送設定、Router 位址與簽名所需資料") },
      { method: 'POST', path: '/gasless/deposit', desc: t("代送入金"), auth: t("EIP-3009 授權") },
      { method: 'POST', path: '/gasless/burn', desc: t("代送跨鏈燒毀"), auth: t("EIP-3009 授權") },
      { method: 'GET', path: '/gasless/requests/{id}', desc: t("單筆代送進度") },
      { method: 'GET', path: '/zap/config', desc: t("Zap 的 Router 與常用代幣") },
      { method: 'GET', path: '/zap/quote', desc: t("換成 USDC 的報價（交易由使用者送出）") },
    ],
  },
  {
    id: 'x402',
    title: t("x402 介面"),
    note: t("採用 x402 v2 的 facilitator 介面：本專案的 settle402-batch（Vault 圈存、批次結算）與 x402 標準的 exact（EIP-3009，款項直接轉給收款方）。"),
    endpoints: [
      { method: 'GET', path: '/x402/supported', desc: t("支援的 scheme、network 與簽名者") },
      { method: 'POST', path: '/x402/verify', desc: t("驗證 PaymentPayload 是否滿足供應商的付款條件") },
      { method: 'POST', path: '/x402/settle', desc: t("settle402-batch：圈存並附署；exact：代送轉帳並等待確認（皆冪等）") },
    ],
  },
]))

/** 範例的欄位與 Backend/src/api/routes/index.js 的實際回應相同；數值僅為示意。 */
const EXAMPLES = {
  meta: 'curl -s https://<gateway>/v1/meta',
  balance: 'curl -s https://<gateway>/v1/user/0x7E5f4552091A69125d5DfCb7b8C2659029395Bdf/balance',
  balanceResponse: `{
  "address": "0x7E5f4552091A69125d5DfCb7b8C2659029395Bdf",
  "availableBalance": "17305000",
  "lockedBalance": "2500000",
  "spentUnposted": "420000",
  "withdrawPending": "0",
  "bondHeld": "0",
  "disputeReserved": "0",
  "totalBalance": "19805000",
  "onChainBalance": "20225000",
  "activeMacaroons": 2,
  "deficit": false,
  "asOf": { "appliedBlock": 47801180, "updatedAt": "2026-10-14T12:00:00.000Z" }
}`,
  withdraw: [
    'curl -s -X POST https://<gateway>/v1/user/0x7E5f4552091A69125d5DfCb7b8C2659029395Bdf/withdraw \\',
    "  -H 'Content-Type: application/json' \\",
    `  -d '{"amount":"1000000","timestamp":1760000000,"signature":"0x…","relay":false}'`,
  ].join('\n'),
}

function MethodTag({ method }: { method: Endpoint['method'] }) {
  return (
    <span
      className={`inline-block w-12 rounded px-1.5 py-0.5 text-center font-mono text-2xs font-semibold ${
        method === 'GET' ? 'bg-sky-50 text-sky-800' : 'bg-amber-50 text-amber-800'
      }`}
    >
      {method}
    </span>
  )
}

export default function ApiDocsPage() {
  return (
    <>
      <DocsLayout
        title={t("API 參考")}
        description={t("Gateway v3 的 HTTP 介面。完整規格見 repo 中的 Backend/docs/Gateway_interface.yaml。")}
        toc={[
          { id: 'conventions', label: t("慣例") },
          { id: 'examples', label: t("請求範例") },
          ...GROUPS.map((g) => ({ id: g.id, label: g.title })),
          { id: 'errors', label: t("錯誤碼") },
        ]}
      >
        <DocSection id="conventions" title={t("慣例")}>
          <ul className="list-disc space-y-2 pl-5">
            <li>{tn("基礎路徑為 {0}，例如 {1}。", <Code>/v1</Code>, <Code>https://&lt;gateway&gt;/v1/meta</Code>)}</li>
            <li>{t("沒有 API key、沒有帳號：寫入操作一律以 EIP-712 簽名授權。")}</li>
            <li>
              {tn(
                "金額一律是 USDC 最小單位（6 位小數）的十進位{0}，例如 {1} 是 1.5 USDC；{2} 代表未知（例如 RPC 不可用），不是 0。",
                <span className="font-medium text-ink">{t("字串")}</span>,
                <Code>&quot;1500000&quot;</Code>,
                <Code>null</Code>
              )}
            </li>
            <li>{tn("分頁參數 {0}、{1}（上限 100）；回應含 {2}。", <Code>page</Code>, <Code>pageSize</Code>, <Code>pagination.totalItems</Code>)}</li>
            <li>{tn("限流以地址與來源 IP 計算，多數讀取端點為每 60 秒 30 次；超過時回 429 並帶 {0}。", <Code>Retry-After</Code>)}</li>
          </ul>
        </DocSection>

        <DocSection id="examples" title={t("請求範例")}>
          <CodeBlock label={t("讀取部署資訊")} code={EXAMPLES.meta} />
          <CodeBlock label={t("查詢帳戶餘額")} code={EXAMPLES.balance} />
          <CodeBlock label={t("回應（金額為 USDC 最小單位字串）")} code={EXAMPLES.balanceResponse} />
          <CodeBlock label={t("申請出金（signature 為帳戶對 WithdrawRequest 的 EIP-712 簽名）")} code={EXAMPLES.withdraw} />
        </DocSection>

        {GROUPS.map((group) => (
          <DocSection key={group.id} id={group.id} title={group.title}>
            {group.note && <p className="text-sm">{group.note}</p>}
            <div className="overflow-hidden rounded-[16px] bg-surface">
              <ul className="divide-y-2 divide-dashed divide-line">
                {group.endpoints.map((endpoint) => (
                  <li key={endpoint.method + endpoint.path} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
                    <span className="flex shrink-0 items-center gap-3 sm:w-[22rem]">
                      <MethodTag method={endpoint.method} />
                      <span className="break-all font-mono text-[0.8125rem] text-ink">{endpoint.path}</span>
                      <CopyButton value={endpoint.path} label={t("複製路徑")} />
                    </span>
                    <span className="flex-1 text-sm text-text-secondary">{endpoint.desc}</span>
                    {endpoint.auth && <span className="badge-neutral shrink-0">{endpoint.auth}</span>}
                  </li>
                ))}
              </ul>
            </div>
          </DocSection>
        ))}

        <DocSection id="errors" title={t("錯誤碼")}>
          <p>
            {t("錯誤回應為 HTTP 狀態碼加")} <Code>{'{ code, message, requestId }'}</Code>{t("。常見的錯誤碼：")}</p>
          <DocTable
            head={['code', 'HTTP', t("說明")]}
            rows={[
              [<Code key="c">40010</Code>, <Code key="h">400</Code>, t("地址格式錯誤")],
              [<Code key="c">40011</Code>, <Code key="h">400</Code>, t("金額格式錯誤")],
              [<Code key="c">40012</Code>, <Code key="h">402</Code>, t("可動用餘額不足")],
              [<Code key="c">40013 / 40014</Code>, <Code key="h">400</Code>, t("使用者／供應商簽名無效")],
              [<Code key="c">40015</Code>, <Code key="h">400</Code>, t("回報金額超過圈存上限")],
              [<Code key="c">40402</Code>, <Code key="h">404</Code>, t("供應商未註冊")],
              [<Code key="c">40905</Code>, <Code key="h">409</Code>, t("回報期限已過")],
              [<Code key="c">40907</Code>, <Code key="h">409</Code>, t("同一張憑證回報了不同金額")],
              [<Code key="c">42901</Code>, <Code key="h">429</Code>, t("請求過於頻繁")],
              [<Code key="c">50003</Code>, <Code key="h">501</Code>, t("此部署未啟用該功能")],
              [<Code key="c">50301 / 50302</Code>, <Code key="h">503</Code>, t("鏈上狀態暫時不可用／Indexer 有缺口或停滯")],
            ]}
          />
        </DocSection>
      </DocsLayout>
    </>
  )
}
