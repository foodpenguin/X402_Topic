# settle402-provider

Settle402 供應商端的付款中介層（版本 {{VERSION}}）。掛在你的 Express 服務前面，就能收 Settle402 的 USDC 付款：驗證使用者的付款憑證、計費、回報用量、保存結算證據，並在 Gateway 不可用時自行把結算送上鏈。

只依賴 `ethers` 與 Node 內建模組。服務內容與資料傳輸完全由你自己處理，不經過 Gateway。

## 安裝

需要 Node.js 22 以上。

```bash
npm install ./settle402-provider-{{VERSION}}.tgz
```

## 最小範例

```js
const express = require("express");
const { ethers } = require("ethers");
const { createProvider, FileStore } = require("settle402-provider");

const rpc = new ethers.JsonRpcProvider(process.env.RPC_URL);
const provider = createProvider({
  wallet: new ethers.Wallet(process.env.PROVIDER_KEY),   // 供應商金鑰：簽票根與用量回報（不需要連 RPC）
  chainId: 84532,                                         // 以下位址取自你自己的設定，不要採信 Gateway 回傳的值
  vault: process.env.VAULT,
  usdc: process.env.USDC,
  rpc,                                                    // 用來讀鏈上的 Vault
  gatewayUrl: process.env.GATEWAY_URL,                    // 用量回報的對象（含 /v1）；省略時不回報，全部走自行結算
  price: 50000n,                                          // 每次呼叫的價格（USDC 最小單位；50000 = 0.05 USDC）
  store: new FileStore("./provider-store"),
  autoSettle: { wallet: new ethers.Wallet(process.env.SETTLE_KEY, rpc) },   // 付 gas 的帳戶
});

const app = express();
// 付款中介層必須掛在 body parser 之前
app.post("/v1/images/generate", provider.middleware, express.json(), (req, res) => {
  res.json({ ok: true, payer: req.x402.payer });
});

provider.reporter.start();   // 憑證到期前自動回報用量；有 autoSettle 時也負責期限前的自行結算
app.listen(4021);
```

`createProvider` 回傳 `middleware`、`requirements`、`close`、`reporter`、`pendingEvidence`、`settleOnChain`、`store`、`address`、`e2eePublicKey`。
完整選項見 `provider/index.js` 開頭的說明（例如 `exitManager`、`maxCredentialTtlSeconds`、`delegatedSigners`、`exact`、`e2eePrivateKey`、`closeBeforeExpirySeconds`）。

## 中介層的行為

- 沒有憑證時回 402 與付款條件。有憑證時離線驗證使用者簽名與 Gateway 附署，再驗證會話金鑰與每次呼叫的簽名，成功的呼叫才計費並回簽票根。
- 憑證快到期、額度用盡或閒置時，簽一份用量回報送給 Gateway，並保存回傳的結算證據。4xx、5xx 的回應不計費。
- 回應會先緩衝再送出，不支援串流回應。

## 必須遵守

- **所有處理同一個供應商地址的行程必須共用同一個持久的 store。** 同一張憑證只能簽一份用量回報，對它簽出兩個不同金額是可被罰沒的雙簽。
  store 遺失或各用各的時，這個保護就不存在。
- 用量與票根在回應送出之前寫入 store。**請定期備份 store 目錄**：Gateway 停機時，它是自行結算的唯一依據。
- 付款中介層必須掛在 body parser 之前（它要對線上傳送的原始內容驗證簽名）。
- 憑證是持有者憑證，請用 TLS 對外提供服務。
- 要接受支出委託的憑證（委派簽名）必須明確設定 `delegatedSigners: true`；自己提供 `checkOnChain` 時要自己處理委派的分支。
- `autoSettle` 的帳戶要有少量原生代幣付 gas。沒有開啟 `autoSettle` 時，Gateway 停機超過結算寬限期後必須有人在自行結算時段內手動呼叫 `provider.settleOnChain(wallet)`，否則該筆收入消滅。
- 已回報的款項若在結算期限前始終無法上鏈（例如使用者鏈上餘額不足），損失由供應商承擔。

## 保存與離線結算

- `provider.pendingEvidence()` 列出尚未確認上鏈的結算證據。
- `require("settle402-provider/provider/evidence")` 的 `loadEvidenceFile` 讀取從主控台匯出的證據檔或 Gateway 回傳的證據。
- `provider.settleOnChain(gasWallet)` 把證據送上鏈；合約逐筆驗證簽名，不需要 Gateway。

## 授權

`UNLICENSED`。僅供已在 Settle402 註冊的供應商使用。
