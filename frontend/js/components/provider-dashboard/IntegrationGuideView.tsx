'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 供應商整合教學（只給已註冊的供應商）：從下載付款中介層到收到第一筆款。
 *
 *   身分判斷    useProviderIdentity：Gateway 的 GET /providers/{address}；未連錢包、未註冊顯示空狀態，
 *              查詢失敗（unknown）不當成未註冊，改顯示無法確認並提供重試
 *   下載        SdkDownloadCard（簽名與下載由它自己處理）
 *   範例對應    Backend/sdk/provider/index.js 的 createProvider 選項與回傳值（開頭的選項說明）；
 *              Backend/examples/provider-server.js（完整服務、關閉流程）；下載包內的 README（providerSdkReadme.md）寫法須與這裡一致
 *
 * 範例裡的選項名稱必須與 createProvider 一致；環境值（chainId、Vault、USDC、Gateway 位址）取自目前連線的 Gateway，
 * 只是方便複製，供應商收款依據的合約位址仍應以自己的設定為準，並請獨立核對。
 */
import Link from 'next/link'
import type { ReactNode } from 'react'
import { BadgeCheck, Server } from 'lucide-react'
import { Code, CodeBlock } from '@/js/components/docs/DocsLayout'
import PageHeader from '@/js/components/PageHeader'
import SdkDownloadCard from '@/js/components/provider-dashboard/SdkDownloadCard'
import EnvironmentNotice, { ContractSourceNote } from '@/js/components/status/EnvironmentNotice'
import Notice, { TextButton } from '@/js/components/status/Notice'
import WalletNotice from '@/js/components/status/WalletNotice'
import { CopyButton, EmptyState } from '@/js/components/ui/primitives'
import { appConfig } from '@/libs/config'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviderIdentity } from '@/libs/hooks/useProviderIdentity'

const INSTALL = `npm install ./settle402-provider-*.tgz ethers express`

const MIDDLEWARE_CODE = `const express = require("express");
const { ethers } = require("ethers");
const { createProvider, FileStore, PAYMENT_INFO_PATH } = require("settle402-provider");

const rpc = new ethers.JsonRpcProvider(process.env.RPC_URL);

const provider = createProvider({
  wallet: new ethers.Wallet(process.env.PROVIDER_KEY),
  chainId: Number(process.env.CHAIN_ID),
  vault: process.env.VAULT,
  usdc: process.env.USDC,
  rpc,
  gatewayUrl: process.env.GATEWAY_URL,
  price: 50000n,
  store: new FileStore(process.env.STORE_DIR),
  autoSettle: { wallet: new ethers.Wallet(process.env.PROVIDER_KEY, rpc) },
});

const app = express();

app.post("/v1/my-api", provider.middleware, (req, res) => {
  res.json({ answer: "hello", payer: req.x402.payer });
});
app.get(PAYMENT_INFO_PATH, provider.paymentInfo);

provider.reporter.start();
const server = app.listen(4021);`

const PRICE_FIXED_CODE = `price: 50000n,`

const PRICE_DYNAMIC_CODE = `price: (req) => (req.query.size === "large" ? 100000n : 50000n),`

const TEST_CODE = `curl -i -X POST http://localhost:4021/v1/my-api \\
  -H "content-type: application/json" \\
  -d '{}'`

const RPC_CHECK_CODE = `curl -s -X POST "$RPC_URL" \\
  -H "content-type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'`

const REPORT_CODE = `provider.reporter.start();`

const SHUTDOWN_CODE = `async function shutdown() {
  provider.reporter.stop();
  await provider.reporter.tick().catch(() => {});
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);`

const SETTLE_CODE = `const pending = await provider.pendingEvidence();
const gasWallet = new ethers.Wallet(process.env.PROVIDER_KEY, rpc);
const result = await provider.settleOnChain(gasWallet);
const preview = await provider.settleOnChain(gasWallet, { dryRun: true });`

/** 一個步驟：編號＋標題＋內容 */
function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="card" aria-labelledby={`step-${n}`}>
      <div className="card-header">
        <h2 id={`step-${n}`} className="card-title flex items-center gap-3">
          <span className="font-pixel text-[13px] text-ember" aria-hidden>
            {String(n).padStart(2, '0')}
          </span>
          {title}
        </h2>
      </div>
      <div className="card-body space-y-4 text-sm leading-[1.8] text-text-secondary">{children}</div>
    </section>
  )
}

/** 選項說明表：選項名稱用等寬字，說明可以換行 */
function OptionTable({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <div className="overflow-x-auto rounded-[12px] bg-surface-subtle">
      <table className="w-full min-w-[28rem] text-left text-sm">
        <tbody className="divide-y-2 divide-dashed divide-line">
          {rows.map(([name, text]) => (
            <tr key={name}>
              <td className="whitespace-nowrap px-4 py-2.5 align-top">
                <Code>{name}</Code>
              </td>
              <td className="px-4 py-2.5 align-top leading-relaxed">{text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** 目前連線環境的值：複製後設成環境變數 */
function EnvValues() {
  const { environment } = useEnvironment()
  const ready = environment.status === 'ready' ? environment : null
  const rows: { option: string; env: string; value: string | null }[] = [
    { option: 'gatewayUrl', env: 'GATEWAY_URL', value: appConfig.apiBaseUrl },
    { option: 'chainId', env: 'CHAIN_ID', value: ready ? String(ready.meta.chainId) : null },
    { option: 'vault', env: 'VAULT', value: ready?.meta.deployment.contracts.vault ?? null },
    { option: 'usdc', env: 'USDC', value: ready?.meta.deployment.contracts.usdc ?? null },
  ]
  // 要自己準備的值：網站不會、也不該替你填
  const own: { option: string; env: string; text: string }[] = [
    { option: 'rpc', env: 'RPC_URL', text: t("Base Sepolia 的節點網址。公開節點會限流，正式使用建議自備。") },
    { option: 'wallet', env: 'PROVIDER_KEY', text: t("註冊錢包的私鑰。只放在伺服器上，不要上傳或提交到版本控制。") },
    { option: 'store', env: 'STORE_DIR', text: t("保存會話與結算證據的資料夾，請用固定的絕對路徑（例如 /var/lib/my-api/provider-store）。") },
  ]
  return (
    <div className="overflow-x-auto rounded-[12px] bg-surface-subtle">
      <table className="w-full min-w-[28rem] text-left text-sm">
        <tbody className="divide-y-2 divide-dashed divide-line">
          {rows.map((row) => (
            <tr key={row.option}>
              <td className="whitespace-nowrap px-4 py-2.5 align-top">
                <Code>{row.option}</Code>
                <span className="mt-0.5 block text-xs text-text-muted">{row.env}</span>
              </td>
              <td className="px-4 py-2.5 align-top">
                {row.value ? (
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span className="break-all font-mono text-xs text-ink">{row.value}</span>
                    <CopyButton value={row.value} label={t("複製")} />
                  </span>
                ) : (
                  <span className="text-text-muted">{t("尚未取得，請確認 Gateway 連線")}</span>
                )}
              </td>
            </tr>
          ))}
          {own.map((row) => (
            <tr key={row.option}>
              <td className="whitespace-nowrap px-4 py-2.5 align-top">
                <Code>{row.option}</Code>
                <span className="mt-0.5 block text-xs text-text-muted">{row.env}</span>
              </td>
              <td className="px-4 py-2.5 align-top leading-relaxed">{row.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Guide() {
  return (
    <div className="space-y-6">
      <div className="card card-body space-y-4">
        <p className="text-sm leading-[1.8] text-text-secondary">
          {t("整合只有幾件事：把付款中介層掛在你的 API 前面、讓它自動回報用量、備份它存下的證據，最後把收入提到錢包。照下面八步做，就能從零走到收到第一筆款。")}
        </p>
        <p className="text-xs text-text-muted">
          {tn(
            "註冊與質押是這一頁之前的事，不在八步之內。流程總覽見「{0}」。",
            <Link key="overview" href="/docs/provider" className="underline underline-offset-2 hover:text-ink">{t("成為供應商")}</Link>
          )}
        </p>
      </div>

      <Notice tone="warning" title={t("你要拿得到註冊錢包的私鑰")}>
        <p>{t("中介層跑在你自己的伺服器上，要用註冊地址的私鑰替每筆票根與用量回報簽名。本網站的 Email 登入錢包（內建錢包）沒有提供匯出私鑰的功能，所以用它註冊的話，這份教學你無法完成。要當供應商，請用自己掌握私鑰的外部錢包（例如 MetaMask）註冊。私鑰只放在伺服器的環境變數，不要寫進程式碼或上傳。")}</p>
      </Notice>

      <Notice tone="warning" title={t("三件必須遵守的事")}>
        <ul className="list-disc space-y-1 pl-5">
          <li>{t("同一個供應商地址的所有行程，必須共用同一個 store 資料夾，而且路徑要固定（用絕對路徑）。分開存放、或換了工作目錄而悄悄換成空的資料夾時，同一張憑證可能被簽出兩份不同金額的回報，這是可被罰沒質押的雙簽。")}</li>
          <li>{t("不要全域掛 app.use(express.json())。付款中介層要自己讀取請求內容，body parser 先讀走的話，中介層會回 500。body parser 只能放在中介層之後（同一條路由上），或用在不收費的路由。")}</li>
          <li>{t("不支援串流回應。中介層要先收完整個回應才能簽票根，串流（逐段送出）的回應會被緩衝。")}</li>
        </ul>
      </Notice>

      <Step n={1} title={t("下載並安裝")}>
        <p>{t("先在下方取得中介層的安裝包（簽名確認你是這個地址的供應商後才會下載）。需要 Node.js 22 以上。")}</p>
        <SdkDownloadCard />
        <p>{t("下載後把檔案放進你的 API 專案資料夾安裝。macOS、Linux 的終端機在資料夾裡只有這一個 .tgz 時可以照抄；Windows（PowerShell、命令提示字元）不會展開星號，資料夾裡有多個 .tgz 時也一樣，請把星號換成實際的檔名。ethers 也一併列出：pnpm、yarn 的嚴格模式下，你的程式直接引用它需要它在自己的依賴裡。")}</p>
        <CodeBlock code={INSTALL} label="shell" />
      </Step>

      <Step n={2} title={t("掛上付款中介層")}>
        <p>{t("下面是最小可用的版本。先把環境值設成環境變數：")}</p>
        <EnvValues />
        <p className="text-xs text-text-muted">{t("你收款依據的 Vault 與 USDC 位址請以自己的設定為準，不要在程式執行時動態向 Gateway 取得。上表的值取自 Gateway，請獨立核對：用區塊鏈瀏覽器開啟 Vault 位址，確認它是合約，且讀取它的 getUSDCAddress() 得到的位址與上表 USDC 相同；chainId 也要和你的 RPC 一致（見步驟 4）。也請與你信任的另一個來源（例如專案公布的部署資訊）對照。")}</p>
        <CodeBlock code={MIDDLEWARE_CODE} label="server.js" />
        <p>{t("各選項的意思：")}</p>
        <OptionTable
          rows={[
            ['wallet', t("供應商錢包。必須是你註冊時用的那個地址的私鑰，用來簽票根與用量回報。私鑰只放在伺服器的環境變數，不要寫進程式碼或上傳。")],
            ['chainId、vault、usdc', t("要結算的鏈與合約位址，取自上面的環境值。")],
            ['rpc', t("讀取鏈上資料的連線（驗證憑證的附署者、確認是否已結算），不需要給它私鑰。")],
            ['gatewayUrl', t("用量回報的對象，位址要包含 /v1。省略時不回報，全部改走自行結算。")],
            ['price', t("每次呼叫的價格，單位是 USDC 的最小單位（1 USDC = 1000000）。")],
            ['store', t("持久保存會話與結算證據的地方，必填。路徑要固定（用絕對路徑），所有行程共用同一個；這個資料夾要備份，見步驟 6。")],
            ['autoSettle', t("Gateway 沒有按時把結算送上鏈時，由你自己送。付 gas 的錢包需要少量 ETH，可以和 wallet 是同一把金鑰，也可以換成另一個只放少量 ETH 的錢包，見步驟 7。")],
            ['delegatedSigners', t("預設 false。開啟後，402 會宣告你接受支出委託（使用者事先設定額度，讓代理在額度內自動付款），Claude 等代理才會用委託憑證自動付款。風險：額度與撤銷在驗證之後仍可能改變，撤銷後已簽出的憑證最久約 5 小時 10 分鐘內仍可能結算，結算失敗的損失由你承擔。自己提供 checkOnChain 時，要自己處理委派的分支。")],
          ]}
        />
        <p>{t("app.get(PAYMENT_INFO_PATH, provider.paymentInfo) 公開你的付款設定（不收費、不含價格）：Gateway 定期讀取，供應商目錄據此標示你是否接受自主付款。沒有掛的話，目錄只能依實際的委託收款紀錄標示。")}</p>
        <p>{t("請求內容會由中介層解析後放在 req.body，付款人的資訊在 req.x402。回應 4xx 或 5xx 時不會計費。")}</p>
      </Step>

      <Step n={3} title={t("設定價格")}>
        <p>{t("價格可以是固定金額，也可以是依請求計算的函式。金額一律用 USDC 最小單位的整數（BigInt）：50000n 是 0.05 USDC，1000000n 是 1 USDC。")}</p>
        <CodeBlock code={PRICE_FIXED_CODE} label="price" />
        <p>{t("依請求計價時，改傳一個函式（可以是 async，回傳 BigInt）。注意：中介層是先算價格、才讀取請求內容，所以計價函式拿不到 req.body，只能用 req.query、req.originalUrl 或 req.headers：")}</p>
        <CodeBlock code={PRICE_DYNAMIC_CODE} label="price" />
        <p>{t("價格會寫進 402 的付款條件。請讓它和你在商家資料裡填的參考單價大致一致，使用者才不會意外。")}</p>
      </Step>

      <Step n={4} title={t("用測試呼叫驗證")}>
        <p>{t("先確認 RPC 可用。這個 402 測試不會用到 RPC，就算 RPC_URL 沒設定也會通過，所以要另外確認。對 RPC 查詢鏈 ID，Base Sepolia 應該回 0x14a34：")}</p>
        <CodeBlock code={RPC_CHECK_CODE} label="shell" />
        <p>{t("啟動服務後，不帶任何支付憑證呼叫一次你的 API：")}</p>
        <CodeBlock code={TEST_CODE} label="shell" />
        <p>
          {tn(
            "正常會收到 {0}。回應內容是一份可以直接讀的 JSON，accepts 裡有價格（amount）與收款地址（payTo）；標頭 {1} 放的是同一份內容的 base64 編碼，給程式讀取。看到這個代表中介層已經擋在你的 API 前面。若直接回 200，表示路由沒有掛上中介層。",
            <Code key="status">HTTP 402</Code>,
            <Code key="header">PAYMENT-REQUIRED</Code>
          )}
        </p>
        <p>{t("要測完整的付款流程，可以請使用者的代理（例如 Claude）實際呼叫一次，細節見使用者教學。")}</p>
      </Step>

      <Step n={5} title={t("自動回報與結算")}>
        <p>{t("中介層不會每次呼叫就上鏈，而是記下每張憑證的用量，在憑證快到期（預設到期前 60 秒）、額度用盡時，簽一份用量回報送給 Gateway，並把回傳的結算證據存進 store。Gateway 再每小時把已回報的項目分批上鏈，收入進入你在 Vault 的餘額。")}</p>
        <p>{t("這個巡檢要啟動才會動作：")}</p>
        <CodeBlock code={REPORT_CODE} label="reporter" />
        <p>{t("start() 可以傳巡檢間隔（毫秒，預設 15000）。服務要關閉時，先停止巡檢，再巡最後一次，然後結束行程。把它接到 SIGINT、SIGTERM（步驟 2 的範例裡 server 就是 app.listen 的回傳值）：")}</p>
        <CodeBlock code={SHUTDOWN_CODE} label="shutdown" />
        <p>{t("最後這一次巡檢只處理已到回報時間、額度用盡、閒置過久，或先前沒送成的會話；其餘的留在 store，下次啟動後繼續處理，所以 store 不能遺失。停機太久、超過結算期限的憑證，款項就收不到了。")}</p>
      </Step>

      <Step n={6} title={t("備份 store 目錄")}>
        <Notice tone="warning">
          <p>{t("store 目錄裡的證據，是 Gateway 停擺時你自己把收入送上鏈的唯一依據。遺失它，已經服務過但還沒上鏈的款項就拿不回來。")}</p>
        </Notice>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>{t("定期把整個資料夾（上例是 STORE_DIR 指定的那個）複製到另一台機器或雲端儲存，並限制誰能讀取，證據檔含有完整的簽名。")}</li>
          <li>{t("不要在服務執行期間刪除或清空它；換伺服器時整個搬過去，不要重新建立一個空的。")}</li>
          <li>
            {tn(
              "也可以按供應商後台的「{0}」，在標題為「結算證據」的頁面匯出證據檔，並用同一頁的功能直接送上鏈。",
              <Link key="evidence" href="/provider-dashboard/evidence" className="underline underline-offset-2 hover:text-ink">{t("備份結算證據")}</Link>
            )}
          </li>
        </ul>
      </Step>

      <Step n={7} title={t("Gateway 停擺時自行結算")}>
        <p>{t("憑證到期後有 2 小時的結算寬限期，這段時間要有 Gateway 的結算附署才能上鏈。結算寬限期過了，不需要 Gateway，你可以自己把簽好名的證據送上鏈；這個自行結算的時段只有再 2 小時，錯過就收不到這筆款項。")}</p>
        <p>{t("步驟 2 的範例已經開啟 autoSettle，中介層會在結算寬限期結束後自動送出，你不用盯著時間。幾個值得知道的選項：")}</p>
        <OptionTable
          rows={[
            ['autoSettle.wallet', t("付 gas 的錢包，要連上 rpc。可以用別的地址，不必是供應商本人，款項一律進憑證上的供應商帳戶。")],
            ['autoSettle.delaySeconds', t("結算寬限期結束後等多久才開始送，預設 60 秒。結算寬限期內留給 Gateway。")],
            ['autoSettle.retrySeconds', t("送失敗或結果不明時多久後重試，預設 300 秒。")],
          ]}
        />
        <p>{t("也可以手動檢查與送出：")}</p>
        <CodeBlock code={SETTLE_CODE} label="settle" />
        <p>{t("pendingEvidence() 列出還沒確認上鏈的證據；dryRun 只預覽、不送出交易。")}</p>
      </Step>

      <Step n={8} title={t("出金")}>
        <p>
          {tn(
            "結算上鏈後，收入會出現在供應商後台的可提領餘額。按後台的「{0}」，進到標題為「出金」的頁面簽名提領，款項就轉到你的錢包。Gateway 沒有回應時，改用 Exit 從鏈上取回。",
            <Link key="withdraw" href="/withdraw?role=provider" className="underline underline-offset-2 hover:text-ink">{t("提領收益")}</Link>
          )}
        </p>
        <p>
          {tn(
            "使用者可以在結算上鏈後的 72 小時內對該筆提出爭議，請到「{0}」留意，並在期限內提交證據。",
            <Link key="disputes" href="/disputes" className="underline underline-offset-2 hover:text-ink">{t("爭議")}</Link>
          )}
        </p>
      </Step>
    </div>
  )
}

export default function IntegrationGuideView() {
  const wallet = useActiveWallet()
  const envResult = useEnvironment()
  const { lookup, refresh } = useProviderIdentity()

  const noWallet = wallet.status === 'disconnected' || wallet.status === 'unavailable' || wallet.status === 'no-wallet'
  const loading = !noWallet && lookup === 'loading'

  return (
    <>
      <PageHeader
        title={t("整合教學")}
        description={t("把付款中介層接上你的 API，從安裝到收到第一筆款。")}
        help="/docs/provider#integration"
        actions={
          lookup === 'provider' && (
            <Link href="/provider-dashboard/evidence" className="btn-secondary">
              {t("備份結算證據")}
            </Link>
          )
        }
      />

      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={envResult} />
          <WalletNotice wallet={wallet} />
        </div>

        {noWallet && (
          <div className="card">
            <EmptyState icon={<Server size={18} />} title={t("連接後才能查看整合教學")}>
              {t("整合教學與中介層下載只給已註冊的供應商。請用上方的「連接錢包」按鈕，連接你註冊用的錢包。")}
            </EmptyState>
            <div className="flex justify-center border-t-2 border-dashed border-line px-5 py-4">
              <Link href="/provider-dashboard/settings" className="btn-primary btn-sm">
                <BadgeCheck size={14} aria-hidden />
                {t("成為供應商")}
              </Link>
            </div>
          </div>
        )}

        {loading && <p className="text-sm text-text-muted">{t("正在確認這個地址是否已註冊為供應商…")}</p>}

        {!noWallet && lookup === 'none' && (
          <div className="card">
            <EmptyState icon={<Server size={18} />} title={t("此地址尚未註冊為供應商")}>
              {t("整合教學與中介層下載只給已註冊的供應商。質押註冊後即可使用。")}
            </EmptyState>
            <div className="flex justify-center border-t-2 border-dashed border-line px-5 py-4">
              <Link href="/provider-dashboard/settings" className="btn-primary btn-sm">
                <BadgeCheck size={14} aria-hidden />
                {t("成為供應商")}
              </Link>
            </div>
          </div>
        )}

        {!noWallet && lookup === 'unknown' && (
          <Notice tone="warning" action={<TextButton onClick={refresh}>{t("重新確認")}</TextButton>}>
            <p>{t("暫時無法確認這個地址是否已註冊為供應商，請稍後再試。")}</p>
          </Notice>
        )}

        {lookup === 'provider' && !noWallet && <Guide />}
        <ContractSourceNote result={envResult} />
      </div>
    </>
  )
}
