# Scheme: `settle402-batch`

本文件依 x402 官方的 scheme 範本（coinbase/x402 `specs/scheme_template.md`：Summary、Use Cases、Appendix）撰寫，描述本專案以 x402 的 scheme 擴充機制定義的自訂 scheme。
內容以 2026-11-19 的源碼為準（D23）。協議層的完整規則見 [協議規格 v3](Protocol_Spec_v3.md) §3～§9、§15。

## Summary

`settle402-batch` 是「預存資金、鏈下圈存、批次結算」的付款方式：

1. 付款人先把 USDC 存入鏈上的 Vault（入金）。
2. 付款人簽一份 `LockAuthorization`（EIP-712；圈存上限 `maxCap`、收款的供應商、有效期），Gateway 在 PostgreSQL 帳本圈存這筆額度後，
   對同一個 digest 附署（`gatewayAttestation`）。兩個簽名組成 x402 v2 的 `PaymentPayload`。
3. 供應商（資源伺服器）**離線驗證**：還原付款人簽名、確認附署者在 Vault 的有效集合內（`Vault.isValidAttestationSigner`）、
   這張憑證尚未在鏈上結算，然後提供服務。同一張憑證可以涵蓋多次呼叫（搭配會話協議時，每次呼叫另有 Voucher 與 Receipt）。
4. 供應商回報實際用量（`UsageReport`，同一張憑證只能簽一個金額），Gateway 每小時以有界批次把逐筆結算送上 Vault
   （以 `macaroonId` 去重）；Gateway 不配合時，供應商在寬限期後可用保存的證據自行送鏈。未用完的圈存在結算期限後釋放。

與 x402 的 `exact` 不同，`settle402-batch` 的 `/settle` 不是轉帳，而是「圈存並附署」；價值在之後的批次結算上鏈時移轉。
因此 `/settle` 回應的 `transaction` 恆為空字串、不回 `amount`。

信任前提（與 `exact` 不同的地方）：圈存在鏈下，供應商信任 Gateway 的附署代表額度已保留；鏈上結算遇付款人餘額不足時該筆會被跳過。
退路是付款人的 Exit 與供應商的自行結算；爭議由 Dispute 合約處理（仲裁者是 Dispute 的 owner）。

## Use Cases

- 高頻、小額的 API 呼叫（例如 AI 推論）：一次圈存涵蓋多次呼叫，每次呼叫不需要鏈上交易。
- 需要結算擔保與爭議途徑的服務：供應商有鏈上質押，付款人可對已結算的款項提出爭議。
- 付款人沒有原生代幣：入金可以用 Gasless（簽名授權），圈存與呼叫只需要簽名。

不適合：一次性的單筆付款給沒有登記在 Registry 的服務（用 `exact`）。

## Appendix

### A. PaymentRequirements（402 的 `accepts[]` 項目）

| 欄位 | 值 |
|------|----|
| `scheme` | `settle402-batch`（2026-11-19 以前為 `batch-settlement`；過渡期內兩者都接受） |
| `network` | `eip155:<chainId>`（目前的測試網為 `eip155:84532`） |
| `asset` | 該部署 Vault 的 USDC 位址 |
| `payTo` | 供應商在 Registry 登記的地址 |
| `amount` | 這次請求的價格（USDC 最小單位）。圈存上限必須 ≥ 它 |
| `maxTimeoutSeconds` | 供應商中介層預設 600 |
| `extra.vault` | Vault 位址（EIP-712 domain 的 `verifyingContract`） |
| `extra.commitmentModel` | `capital-backed` |
| `extra.pricePerCall` | 單次價格（與 `amount` 相同） |
| `extra.suggestedCommitment` | 建議的圈存額（單次價格 × 建議的呼叫次數） |
| `extra.session` | `{ required }`：是否要求會話協議（規格 §15） |
| `extra.delegatedSigners` | 選用，`true` 表示這個供應商接受**委派簽名**的憑證（支出委託，見 G 節）。沒有宣告就是不接受：代理不會對它使用委託憑證 |
| `extra.e2ee` | 選用的端對端加密公鑰（僅供參考；以 Registry 登記的為準） |
| `extra.gateway` | 簽發憑證的 Gateway 位址 |

### B. PaymentPayload

```json
{
  "x402Version": 2,
  "resource": { "url": "...", "description": "...", "mimeType": "application/json" },
  "accepted": { "scheme": "settle402-batch", "...": "客戶端選中的那一項 PaymentRequirements" },
  "payload": {
    "authorization": { "user": "0x…", "provider": "0x…", "macaroonId": "0x…(bytes32)", "maxCap": "…", "chainId": "…", "expiresAt": "…", "nonce": "…" },
    "signature": "0x…(付款人對 LockAuthorization 的 EIP-712 簽名)",
    "gatewayAttestation": "0x…(Gateway 附署者對同一個 digest 的簽名)"
  }
}
```

EIP-712 domain：`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`；型別 `LockAuthorization(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)`。
`accepted` 不在任何簽名內：Gateway 簽發時填圈存上限，客戶端（`sdk/agent`）以供應商 402 的那一項取代。

### C. 驗證規則（資源伺服器，`sdk/common/credential.js` 的 `verifyPaymentPayload`）

1. `x402Version == 2`；`accepted.scheme` 是 `settle402-batch`（或舊名）；`accepted.network == eip155:<chainId>`。
2. `authorization.chainId` 與 `provider` 是自己；`accepted.payTo == authorization.provider`。
3. `0 < accepted.amount ≤ maxCap`；`accepted.asset`（若提供）是 USDC；`accepted.extra.vault`（若提供）是自己信任的 Vault。
4. `expiresAt > now`；`maxCap ≥` 這次請求的價格。
5. 還原 `signature` 必須是 `authorization.user`（**預設**；供應商宣告 `delegatedSigners` 之後，也可以是已登記的委派金鑰，見 G 節）；還原 `gatewayAttestation` 得到附署者，讀鏈確認 `Vault.isValidAttestationSigner(附署者)`，
   且 `Vault.isSettled(macaroonId) == false`。

驗證結果的 `payer` 一律是 `authorization.user`（被扣款的帳戶），另有 `signer`（還原出的簽名者；擁有者本人簽時與 `payer` 相同）與 `delegated`。

### D. Facilitator 端點（Gateway）

- `GET /x402/supported`：`kinds` 含 `{ x402Version: 2, scheme: "settle402-batch", network, extra: { vault, asset, commitmentModel } }`；
  `signers[network]` 含 Gateway 的附署者地址。
- `POST /x402/verify`：只讀。以請求中的 `paymentRequirements` 為準；已簽發的憑證另回 `extra.commitmentId`。委派簽名的憑證另驗委託與撤銷；回傳的 `payer` 是 `authorization.user`，另加 `signer` 欄位（G 節）。
- `POST /x402/settle`：對尚未簽發的 `LockAuthorization` 圈存並附署（冪等）；回應 `{ success, transaction: "", network, payer, extensions: { commitmentId, lockedAmount, gatewayAttestation, paymentPayload, settleDeadline } }`。

### E. 與官方 `batch-settlement` 的差異

官方 x402 在 2026-05 合併的 `batch-settlement` EVM 綁定是逐通道的單向支付通道；本 scheme 是 Vault 單一帳戶加鏈下圈存，兩者的 payload、驗證與結算都不同、無法互通。
本專案原本也用 `batch-settlement` 這個名字，2026-11-19 改名以避免泛用工具以官方語意解讀本專案的 payload。

### F. 參考實作

- 資源伺服器：`Backend/sdk/provider`（Express 相容中介層；同時可宣告 `exact`）
- 客戶端：`Backend/sdk/agent`
- Facilitator：`Backend/src/api/routes/index.js` 的 `/x402/*`、`Backend/src/core/credential.js`

### G. 委派簽名（支出委託）與驗證規則的變更

擁有者可以簽一份 `SpendingMandate`，授權一把已在 Vault 登記的**委派金鑰**在上限內代簽 `LockAuthorization`（`user` 仍是擁有者；規則見[協議規格 v3](Protocol_Spec_v3.md) §5.1）。
Vault 在鏈上強制單張上限、總額、期限與撤銷。這讓 C 節第 5 步的「簽名者必須是 `user`」有了例外，**是破壞性變更**：

- 供應商要接受委託憑證，在 402 的 `extra` 宣告 `delegatedSigners: true`（`createProvider({ delegatedSigners: true })`）。沒宣告的供應商不需要任何改動：沒有更新的驗證者會把委派簽名的憑證判為 `invalid_user_signature`（安全的失敗方向）。
- **驗證規則（宣告之後）**：簽名者不是 `user` 時，必須再讀鏈確認：
  1. `Vault.getDelegateMandate(簽名者)` 不為 0（簽名者是已登記的委派金鑰；否則是 `invalid_user_signature`，與沒有委託時相同）；
  2. 依與合約相同的順序檢查：委託的 `owner == user`（`mandate_owner_mismatch`，11）、`maxCap ≤ maxPerLock`（`mandate_cap_per_lock`，12）、
     `expiresAt > validAfter` 且 `expiresAt ≤ 委託到期 + MAX_MACAROON_TTL`（`mandate_time_bound`，16）、已撤銷時 `expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`（`mandate_revoked_bound`，14）、
     剩餘額度 `totalCap − mandateSpent > 0`（`mandate_total_exceeded`，15）；`validAfter` 尚未到（13）是暫時性的，驗證時可以接受。
  3. **不可以只放寬「簽名者 ≠ user」**：還原簽名永遠得出某個地址，任何人隨便簽的憑證都會通過。
  參考實作：`sdk/common/credential.js` 的 `verifyPaymentPayload(payment, { …, delegation: "allow" })`（預設 `"reject"`）與 `checkOnChain`；`scripts/provider-verify.js --allow-delegated`。
- **這只是輔助判斷，不是保證**：額度可能在驗證之後被其他憑證用完，委託也可能在驗證之後才被撤銷。真正的保證是 Gateway 的附署（簽發前檢查委託、額度占用與撤銷）。
  結算失敗時（原因碼 11～16，其中只有 13 可重送）損失依 D22 由供應商承擔。
- **會話協議**：`SessionKey` 的簽名者必須等於憑證的簽名者（`verifySessionKey` 以 `expect.signer` 驗證）。委派金鑰不能替擁有者本人簽的憑證綁定會話。
- **結算證據**：供應商側的證據包與 `SettlementItem` 格式不變；Gateway 停機時，供應商仍可自行結算委託憑證（Vault 從鏈上狀態解析委託）。
- **付款人身分**：`/x402/verify` 與 SDK 回傳的 `payer` 一律是 `authorization.user`，另有 `signer`。把 `payer` 當成「簽名者」的第三方實作要改。
- 一份委託只由一個 Gateway 帳本簽發。
