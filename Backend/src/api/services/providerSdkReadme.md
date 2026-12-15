# settle402-provider

Settle402 供應商端的付款中介層（版本 {{VERSION}}）。掛在你的 Express 服務前面，就能收 Settle402 的 USDC 付款：驗證使用者的支付憑證、計費、回報用量、保存結算證據，並在 Gateway 不可用時自行把結算送上鏈。

只依賴 `ethers` 與 Node 內建模組。服務內容與資料傳輸完全由你自己處理，不經過 Gateway。

## 安裝

需要 Node.js 22 以上。

```bash
npm install ./settle402-provider-{{VERSION}}.tgz ethers express
```

（套件的依賴本來就包含 ethers；這裡一併列出，是因為 pnpm、yarn 的嚴格模式下，你的程式直接 `require("ethers")` 需要它在自己的依賴裡。）

## 環境變數

| 變數 | 說明 |
|---|---|
| `RPC_URL` | Base Sepolia 的節點網址。公開節點會限流，正式使用建議自備。沒有設定時會連到本機而不是測試網，402 測試照樣通過，但驗證憑證與結算會失敗。 |
| `PROVIDER_KEY` | 註冊錢包的私鑰，只放在伺服器上，不要上傳或提交到版本控制。 |
| `CHAIN_ID`、`VAULT`、`USDC`、`GATEWAY_URL` | 取自主控台整合教學頁的環境值（`GATEWAY_URL` 要包含 `/v1`）。收款依據的位址請自己核對：用區塊鏈瀏覽器確認 Vault 位址是合約，且它的 `getUSDCAddress()` 與你設定的 USDC 位址相同。 |
| `STORE_DIR` | 保存會話與結算證據的**絕對路徑**（例如 `/var/lib/my-api/provider-store`）。 |

## 最小範例

```js
const express = require("express");
const { ethers } = require("ethers");
const { createProvider, FileStore, PAYMENT_INFO_PATH } = require("settle402-provider");

const rpc = new ethers.JsonRpcProvider(process.env.RPC_URL);
const provider = createProvider({
  wallet: new ethers.Wallet(process.env.PROVIDER_KEY),   // 供應商金鑰：簽票根與用量回報（不需要連 RPC）
  chainId: Number(process.env.CHAIN_ID),                  // 以下位址取自你自己的設定，不要採信 Gateway 回傳的值
  vault: process.env.VAULT,
  usdc: process.env.USDC,
  rpc,                                                    // 用來讀鏈上的 Vault
  gatewayUrl: process.env.GATEWAY_URL,                    // 用量回報的對象（含 /v1）；省略時不回報，全部走自行結算
  price: 50000n,                                          // 每次呼叫的價格（USDC 最小單位；50000 = 0.05 USDC）
  store: new FileStore(process.env.STORE_DIR),            // 固定的絕對路徑；所有行程共用同一個
  // 付 gas 的帳戶：這裡用同一把金鑰；也可以換成另一個只放少量 ETH 的錢包
  autoSettle: { wallet: new ethers.Wallet(process.env.PROVIDER_KEY, rpc) },
});

const app = express();
// 付費路由不需要（也不要）自己掛 body parser：中介層會讀取請求內容並放進 req.body
app.post("/v1/images/generate", provider.middleware, (req, res) => {
  res.json({ ok: true, payer: req.x402.payer });
});
// 公開的付款設定（不收費）：Gateway 定期讀取，供應商目錄據此標示是否接受支出委託
app.get(PAYMENT_INFO_PATH, provider.paymentInfo);

provider.reporter.start();   // 憑證到期前自動回報用量；有 autoSettle 時也負責期限前的自行結算
const server = app.listen(4021);

// 關閉服務：停止巡檢，再巡一次，然後結束
async function shutdown() {
  provider.reporter.stop();
  await provider.reporter.tick().catch(() => {});
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
```

價格函式（`price: (req) => ...`）在讀取請求內容之前就會執行，拿不到 `req.body`；要依請求計價，請用 `req.query`、`req.originalUrl` 或 `req.headers`。

關閉時的最後一次巡檢只處理已到回報時間、額度用盡、閒置過久或先前沒送成的會話；其餘的留在 store，下次啟動後繼續處理，所以 store 不能遺失。

`createProvider` 回傳 `middleware`、`paymentInfo`、`requirements`、`close`、`reporter`、`pendingEvidence`、`settleOnChain`、`store`、`address`、`e2eePublicKey`。
完整選項見 `provider/index.js` 開頭的說明（例如 `exitManager`、`maxCredentialTtlSeconds`、`delegatedSigners`、`exact`、`e2eePrivateKey`、`closeBeforeExpirySeconds`）。

`paymentInfo` 回傳公開的付款設定（接受的付款方式、是否接受委託憑證；不含價格），要掛在網域根目錄的 `PAYMENT_INFO_PATH`（`/.well-known/settle402`，如上面的範例）。Gateway 定期先讀 `{endpointUrl}/.well-known/settle402`，讀不到再讀端點網域根目錄的這個路徑（登記的端點帶路徑時，也可以掛在端點路徑底下），在供應商目錄標示是否接受自主付款；沒有掛的話，目錄只能依實際的委託收款紀錄標示，沒有紀錄時顯示「未確認」。端點必須是 https，而且要能從網際網路連到。

## 中介層的行為

- 沒有憑證時回 402 與付款條件。有憑證時離線驗證使用者簽名與 Gateway 附署，再驗證會話金鑰與每次呼叫的簽名，成功的呼叫才計費並回簽票根。
- 憑證快到期、額度用盡或閒置時，簽一份用量回報送給 Gateway，並保存回傳的結算證據。4xx、5xx 的回應不計費。
- 回應會先緩衝再送出，不支援串流回應。

## 必須遵守

- **所有處理同一個供應商地址的行程必須共用同一個持久的 store。** 同一張憑證只能簽一份用量回報，對它簽出兩個不同金額是可被罰沒的雙簽。
  store 遺失或各用各的時，這個保護就不存在。
- 用量與票根在回應送出之前寫入 store。**請定期備份 store 目錄**：Gateway 停機時，它是自行結算的唯一依據。
- **不要全域掛 `app.use(express.json())`。** 付款中介層要自己讀取原始內容驗證簽名，body parser 先讀走的話，中介層會回 500。body parser 只能放在中介層之後（同一條路由上），或用在不收費的路由。
- store 的路徑要固定（用絕對路徑，不要用相對路徑：換工作目錄會悄悄換成空的 store），所有行程共用同一個。
- 憑證是持有者憑證，請用 TLS 對外提供服務。
- 要接受委託憑證（委派簽名；使用者事先設定額度，讓代理在額度內自動付款）必須明確設定 `delegatedSigners: true`，402 才會宣告支援，代理才會用委託憑證付款。額度與撤銷在驗證之後仍可能改變，結算失敗的損失由供應商承擔；自己提供 `checkOnChain` 時要自己處理委派的分支。
- `autoSettle` 的帳戶要有少量原生代幣付 gas。沒有開啟 `autoSettle` 時，Gateway 停機超過結算寬限期後必須有人在自行結算窗口內手動呼叫 `provider.settleOnChain(wallet)`，否則該筆收入消滅。
- 已回報的款項若在結算期限前始終無法上鏈（例如使用者鏈上餘額不足），損失由供應商承擔。

## 保存與離線結算

- `provider.pendingEvidence()` 列出尚未確認上鏈的結算證據。
- `require("settle402-provider/provider/evidence")` 的 `loadEvidenceFile` 讀取從主控台匯出的證據檔或 Gateway 回傳的證據。
- `provider.settleOnChain(gasWallet)` 把證據送上鏈；合約逐筆驗證簽名，不需要 Gateway。

## 授權

`UNLICENSED`。僅供已在 Settle402 註冊的供應商使用。
