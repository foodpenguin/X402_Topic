# 代理付款規劃（二）：支出委託與自主付款（2026-12-01，設計修訂中）

> **狀態：設計修訂中，再審查一輪才開工。** 這一份需要修改合約（Vault、ExitManager）、會話協議（§15）與 Gateway。
> 前提：[AGENT_APPROVAL_PLAN_2026-12.md](AGENT_APPROVAL_PLAN_2026-12.md)（代管的代理服務加每張憑證確認）完成並通過測試網驗收。
> 本文件取代該規劃第三版中的委託部分，並依第三版的兩份審查修訂，處理方式見第 11 節。
> 基準：`FP` 分支 `76495bb`。協議規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準。

---

## 0. 目標與結論

讓擁有者授權代理服務**在上限內自主付款**，不必每張憑證都確認：

1. 擁有者簽一份**支出委託**（`SpendingMandate`），授權一把**委派金鑰**代簽 `LockAuthorization`（`user` = 擁有者）。
2. 委託要在 Vault **登記**；登記時委派金鑰必須證明持有權（proof of possession）。一把委派金鑰只能登記一次。
3. **Vault 在鏈上強制**單張上限、總額、期限與撤銷。最壞損失是所有有效委託的總額加起來，由合約保證。
4. **Gateway 強制**擁有者簽名的政策中的供應商允許清單。只入侵代理服務，不足以把錢付給攻擊者的供應商。
5. 只有**外部錢包**可以簽委託與政策，Email 錢包不行（第 2 節）。

---

## 1. 決定（使用者 2026-12-01）

| # | 決定 |
|---|---|
| 1 | 委託以鏈上登記與憑證綁定 |
| 2 | 撤銷：Gateway 簽發前讀鏈上最新狀態，鏈上另有撤銷寬限期 `REVOKE_GRACE` |
| 3 | 政策以 Gateway 為準，由主控台直接上傳並讀回確認 |
| 4 | Email 錢包不能簽委託與政策 |
| 5 | 委託模式要求供應商在 402 回應中宣告支援委派簽名；沒宣告就不付款 |
| 6 | Exit 的保留額：額度部分用掉時多保留的部分不另外處理，揭露即可（第 4.6 節）（預設，可再議） |
| 7 | 爭議的 gas：先揭露「擁有者沒有 ETH 就不能發起爭議」；代送爭議列為待決（第 10 節） |

---

## 2. 信任範圍（要揭露）

1. **營運方的上限**：擁有者所有有效委託的 `totalCap` 加總，不是單一份。在這個總額內，營運方只能付給 Gateway 上擁有者政策允許的供應商。
2. **Gateway 與代理服務同時被入侵**：允許清單會失效，最壞損失仍以委託總額為上限，由合約保證。
3. **Email 錢包**：主控台的程式能決定要不要跳出簽名確認畫面，所以「只有外部錢包可以簽委託」這條規則，只對誠實的主控台有效。
   - Email 錢包使用者對主控台與營運方的信任，本來就涵蓋整個帳戶（見規劃（一）第 2.2 節）；
   - 委託功能不會讓這件事變得更好，所以不提供給 Email 錢包。
4. **撤銷的空窗**：
   - Gateway 在撤銷交易上鏈後就不再附署；
   - 鏈上保證的界線是 `expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` 的憑證仍可結算，最晚到 `revokedAt + 5 小時 + REVOKE_GRACE`；
   - Gateway 也被入侵時，撤銷後這段時間內仍可能簽出新的短效憑證，金額以剩餘總額為上限。
5. **緊急停用**：擁有者把 Gateway 上的政策改成「允許清單為空」，不需要 gas、立即生效（第 5.3 節）。鏈上撤銷是第二道防線。
6. **已用額度不回沖**：爭議退款與雙簽補償會回到擁有者的帳戶，但委託額度不會恢復。

---

## 3. 型別

所有型別都使用 domain A（`X402Types.domainSeparator`，名稱 `X402`，綁定 chainId 與 Vault）。

| 型別 | 簽名者 | 欄位 |
|---|---|---|
| `SpendingMandate` | 擁有者 | `owner, delegate, maxPerLock, totalCap, validAfter (uint64), expiresAt (uint64), registerBy (uint64), salt` |
| `DelegateAcceptance` | 委派金鑰 | `{ mandateHash }`：proof of possession |
| `RevokeMandate` | 擁有者 | `{ SpendingMandate mandate }`：巢狀結構，錢包會顯示委託內容 |

- `mandateHash` 是完整的 EIP-712 digest（含 domain），所以不同鏈或重新部署之間不會撞名。
- `AgentPolicy`（第 5.3 節）使用代理政策自己的 domain。

---

## 4. 合約

### 4.1 登記：`registerMandate(mandate, ownerSig, delegateSig)`

任何人都可以代送，並逐項檢查：

1. `ownerSig` 由 `mandate.owner` 簽；`delegateSig` 由 `mandate.delegate` 對 `mandateHash` 簽（DelegateAcceptance）。
2. `owner ≠ 0`、`delegate ≠ 0`、`delegate ≠ owner`。
3. **時間**：
   - `block.timestamp ≤ registerBy`；
   - `validAfter < expiresAt`；
   - `validAfter ≥ block.timestamp − MAX_CLOCK_SKEW`；
   - `expiresAt ≤ block.timestamp + MAX_MANDATE_DURATION`。
   
   這樣委託有絕對時間上限，`validAfter` 不能設在遙遠的未來。
4. 這份 `mandateHash` 沒有被撤銷。尚未登記的委託也可以撤銷，見第 4.4 節。
5. **`delegateMandate[delegate]` 尚未使用**：一把金鑰只能登記一次，即使撤銷或過期也不能再用。

**冪等**：同一份委託重送時回傳成功、不 revert，讓代送者不會誤判失敗。

成功時寫入 `mandates[h]` 與 `delegateMandate[delegate] = h`，並發出 `MandateRegistered`，事件帶完整欄位。

搶先登記：攻擊者沒有委派金鑰，就簽不出 `delegateSig`，所以搶不到別人的委派地址。

### 4.2 結算：`_trySettle` 的委託分支

1. **還原出的簽名者等於 `auth.user`**：走原本的流程，完全不變。
2. **否則查 `delegateMandate[簽名者]`**：
   - **查不到**：回 `R_INVALID_USER_SIG`（5），與既有語意相同；
   - **查到委託 `m`**：只做「比較」，不寫入任何狀態：
     - `m.owner == auth.user`；
     - `auth.maxCap ≤ m.maxPerLock`；
     - `auth.expiresAt > m.validAfter`，而且 `block.timestamp ≥ m.validAfter`；
     - `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL`；
     - 已撤銷時，`auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`；
     - `amount ≤ m.totalCap − mandateSpent[h]`。
     
     不符時回傳新的原因碼，從 11 起編。
3. 其餘檢查照舊：圈存附署、供應商簽名、階段一的結算附署、餘額。
4. **在實際入帳的同一處**（`Vault.sol:348` 扣款處）才寫入 `mandateSpent[h] += amount`（毛額，含手續費）。
   - 任何失敗都不會累計額度；`R_INSUFFICIENT_BALANCE` 重送也不會重複累計。
5. 照舊發出 `SettlementItemApplied`，另外再發 `DelegatedSettlementApplied(macaroonId, mandateHash, owner, amount, spentAfter)`。

**算術一律寫成不會溢位或下溢的比較**，例如 `amount > total − spent`、`expiresAt > validAfter`。任何惡意輸入都只讓單筆被拒，不會讓整批 revert。

**不變量**：`mandateSpent[h]` 等於這份委託所有 `SettlementItemApplied` 金額的總和。

### 4.3 會話協議（規格 §15）

- `SessionKey` 的簽名者，**必須等於這張憑證 `LockAuthorization` 的簽名者**：
  - 擁有者本人簽的憑證，由擁有者簽 `SessionKey`；
  - 委派簽的憑證，由同一把委派金鑰簽。
- 供應商可以從 `userSignature` 還原出簽名者，不需要改型別。
- 委派金鑰因此不能替擁有者自己簽的憑證綁定會話。

### 4.4 撤銷

- `revokeMandate(SpendingMandate m)`：要求 `msg.sender == m.owner`，**已登記或尚未登記的委託都可以撤銷**。
- `revokeMandateFor(SpendingMandate m, ownerSig)`：任何人都可以代送。
- `revokedAt[h]` **只寫第一次**；撤銷不受 pause 影響；發出 `MandateRevoked(mandateHash, owner, revokedAt)`。
- `registerMandate` 遇到已撤銷的雜湊就拒絕。這樣擁有者簽了卻不想用的委託，可以事先作廢，營運方也無法挑選要登記哪一份。
- 主控台每次重簽都換一把新的委派金鑰。

### 4.5 常數（待實測確定，第 10 節）

| 常數 | 暫定值 | 用途 |
|---|---|---|
| `REVOKE_GRACE` | 10 分鐘 | 涵蓋 Gateway 讀到撤銷的延遲與時鐘誤差 |
| `MAX_MANDATE_DURATION` | 30 天 | 委託最長期間，也界定 Exit 最長被卡住的時間 |
| `MAX_CLOCK_SKEW` | 5 分鐘 | 登記時 `validAfter` 可以早於區塊時間的容許量 |

### 4.6 Exit

- `ExitManager._validateChallenge` 加上委託分支。Vault 提供 view 函式 `delegatedLockStatic(auth, sig)`，只回傳靜態檢查（委託存在、擁有者、`maxPerLock`）的結果與 `mandateHash`；時間與額度依情境分別判斷：
  - **挑戰時**不要求 `block.timestamp ≥ validAfter`，因為之後結算時可能成立；
  - **額度**：這次 Exit、這份委託仍有效的挑戰保留額，加上新挑戰的 `maxCap`，不超過 `totalCap − mandateSpent`。已結算或已釋放的挑戰不計入。
- **額度不足的單筆略過、不 revert**，讓先送的挑戰無法讓後送的整批失敗。
- 挑戰紀錄加記 `mandateHash`。
- **可釋放的條件**：
  - 原本：已結算、已過結算期限；
  - 新增：委託已撤銷，而且這張憑證超出撤銷界線；
  - 新增：委託額度已用完。
- **揭露（決定 6）**：委託額度部分用掉時，挑戰保留的金額可能多於這份委託實際還能結算的金額。多保留的部分仍在 Vault 裡，沒有損失，最晚在結算期限釋放。
- **Gateway**：擁有者有 Exit 進行中時，停止一切簽發（既有的 `assertNoActiveExit`）。
- 依規格 §3，Exit 前簽發的憑證本來就會在可領取前結算或消滅。挑戰路徑只處理 Exit 之後仍被簽發的情況（例如 Indexer 落後），不是主要的防線。

### 4.7 驗收工具

- **測試**：單元、fuzz、不變量：
  - 任何 calldata 都不超過 `totalCap`；
  - 以各種失敗原因重送 N 次，`mandateSpent` 都不變；
  - 搶先登記失敗；
  - 已撤銷的委託不能登記；
  - Exit 挑戰受額度限制，而且不會讓整批 revert。
- **大小**：`forge build --sizes`。Vault 目前 17,910 bytes，估計會增加 3～5 KB，必須低於 24,576。
- **gas**：以 Base Sepolia 實測一般與委託結算的 gas 與 calldata 成本（D19）。
- **storage**：`check-storage-layout` 涵蓋 Vault 與 ExitManager。
- 不授予任何新角色（D10）；只支援 EOA（D12）。

---

## 5. Gateway

### 5.1 委託的鏡像與預留

- Indexer 處理 `MandateRegistered` 與 `MandateRevoked`；新資料表 `SpendingMandate`（migration `0012`）。
- `MacaroonTicket` 加兩個欄位：`mandateHash`、`signerAddress`。稽核紀錄標記委派簽發。
- **已用額度在 `SettlementItemApplied` 的同一筆交易中**，依 `MacaroonTicket.mandateHash` 累加。`DelegatedSettlementApplied` 只用來核對，避免兩個事件分開提交造成預留空窗。
- **預留直接從憑證表計算**：
  - 已上鏈的委託憑證：計 `onChainAmount`；
  - 其他委託憑證：在 `settleDeadline` 之前一律計整個 `maxCap`，包括回報 0、尚未上鏈、自行結算尚未入帳；
  - 過了 `settleDeadline`，以 finality 區塊的時間判定，依鏈上紀錄結案。
  
  簽發條件：`預留合計 + 這張的 maxCap ≤ totalCap`。
- **對帳**：鏈上 `mandateSpent` 在同一個 `scannedBlock` 讀取，與 PG 比對。
- **一份委託只能由一個 Gateway 帳本簽發**，要寫進規格。

### 5.2 簽發（沿用 `/auth/macaroon/prepare` 與 `/auth/macaroon`）

簽名者是登記給 `auth.user` 的委派金鑰時，依序：

1. **開 PG 交易之前**，以 `latest`、使用 `statusReadTimeoutMs` 讀撤銷狀態；讀取失敗或已撤銷就拒絕。
   - 這是只會拒絕的讀取，不是帳本來源，屬於 D20（Indexer 使用 safe）之外的例外，要寫明；
   - 交易期間撤銷才落地的情況，由 `REVOKE_GRACE` 涵蓋。
2. **重用全部既有檢查**：`assertAccountOperable`、`assertNoActiveExit`、`assertProviderExposure`。
3. **鎖定順序**：帳戶列 → `SpendingMandate` 列（`FOR UPDATE`）→ 供應商的 advisory lock。
4. **時間與上限**：委託有效、`maxCap ≤ maxPerLock`，以及和合約相同的時間界線。
5. **預留**（第 5.1 節）。
6. **政策**（第 5.3 節）：有生效中的政策，而且 `auth.provider` 在允許清單內、這一小時的簽發張數未超過上限。

**`/x402/settle` 不簽發委託憑證**：委派簽的未簽發授權一律拒絕。委託的所有檢查放在 `issue()` 內，路由只是再擋一層。

### 5.3 政策（以 Gateway 為準）

- **`AgentPolicy`**：
  - 欄位：`{owner, agentId, mandateHash, policyHash, issuedAt}`；
  - domain：`{ name: "Settle402 Agent", version: "1", chainId, verifyingContract: Vault }`；
  - `policyHash` 是驗證並補完預設值後，依 RFC 8785 序列化的雜湊；
  - schema 放在 `Backend/sdk/common`，Gateway、代理服務、前端共用，並有共用向量。
- **上傳與讀回**：
  - `POST /policies`：由主控台直接送擁有者的簽名，不經代理服務；
  - Gateway 存進新資料表，記錄版本、`mandateHash` 與內容；
  - 主控台讀回目前生效的政策雜湊，顯示給擁有者確認。
- **規則**：
  - 只接受 `issuedAt` 比現行版本新的政策；
  - **沒有政策，或政策的 `mandateHash` 不是這份委託，一律拒絕簽發**；
  - 允許清單**空白表示「不允許」**，也就是緊急停用。
- **順序**：先登記委託，再簽政策，因為政策含 `mandateHash`。
- **Gateway 執行**：供應商允許清單、每小時簽發張數。
- **代理服務執行**：單次價格上限、exact 主機、每日次數、門檻條件。代理服務從 Gateway 讀取同一份政策，不自己保存另一份。

### 5.4 x402 與供應商

- **供應商宣告支援**（決定 5）：402 回應的 `extra` 加上 `delegatedSigners: true`。
  - 代理服務只對有宣告的供應商簽發委託憑證；
  - 被拒原因是 `invalid_user_signature` 或 `session_not_signed_by_payer` 時，不自動重開，改回報錯誤。
- **`/x402/verify`**：已附署的委託憑證要驗證委託與撤銷。回傳的 `payer` 定為 `auth.user`，另外加 `signer` 欄位。
- **供應商 SDK**：
  - `verifyPaymentPayload` 接受登記的委派簽名；
  - 會話驗證依第 4.3 節；
  - `checkOnChain` 讀委託與撤銷，規則與合約完全一致；
  - 剩餘額度只作輔助判斷，真正的保證是 Gateway 的附署。
- **其他驗證者也要更新**：`scripts/provider-verify.js`、`x402_scheme_settle402_batch.md`、規格 §18。要寫明這是破壞性變更，以及第三方實作者怎麼改。
- **證據包、`SettlementItem`、`provider-settle.js` 的格式不變**：Gateway 停機時，供應商可以自行結算委託憑證。

### 5.5 限流與代送

- `/auth/*` 的中介層改成以 IP 為鍵，搭配驗證後的簽名者限流（第 5.2 節）。代理服務出口 IP 的配額由設定指定；這等於讓代理服務有特別待遇，要記錄它和「無須許可」原則的關係。
- 代送 `registerMandate` 與 `revokeMandateFor`：比照 D23，設限流與每日預算。
- `GET /mandates?owner=` **公開**：資料本來就在鏈上事件裡，依 D18 不以簽名隱藏。

### 5.6 其他

- `settlementPoster`：`R_MANDATE_*` 列為告警等級；它不是暫時性錯誤，不重試，到期由 D22 沖銷並標明原因。
- `exitChallenger`：支援委託憑證，並一併處理 `runOnce({ urgentOnly })`。
- 原因碼對照表：`abis.js`、`settlementPoster.js:42`、`sdk/provider/settle.js:42`。

---

## 6. 代理服務（在規劃（一）的基礎上）

1. **委派金鑰**：放在 KMS，每份委託一把，不能匯出；登記時由它簽 `DelegateAcceptance`。
2. **代簽**：依 Gateway 上的政策與門檻條件判斷；符合就以委派金鑰簽 `LockAuthorization` 與 `SessionKey`，否則改走每張憑證確認。
3. **門檻**：以最壞支出（圈存上限）計算，自主支出的累計與其他上限分開。
4. **自動路徑**：
   - 「既有會話被拒時自動開新憑證」只在供應商宣告支援、而且被拒原因不是簽名不符時才允許；
   - exact 不支援委託；
   - 自動補充一律關閉。
5. **停用會話的訊號**：監看鏈上的 `MandateRevoked`、`ExitRequested`（`latest`），並在每次簽 Voucher 前檢查本機狀態。
6. **OAuth**：委託模式的權杖只發給預先核可的 redirect（claude.ai 的回呼、localhost），或另外要求擁有者以錢包簽一次同意。權杖帶模式範圍與支出上限。

---

## 7. 主控台

1. **只限外部錢包**：
   - 主控台依 Privy 的 `isEmbedded` 拒絕 Email 錢包簽委託與政策，並說明原因；
   - 這只對誠實的主控台有效，第 2 節第 3 點要揭露。
2. **委託**：
   - 設定單張上限、總額、期限、登記截止時間；
   - 代理服務產生新的委派金鑰並簽 `DelegateAcceptance`；
   - 擁有者簽 `SpendingMandate`，由 Gateway 代送登記，或自己送出。
3. **政策**：委託登記之後才簽 `AgentPolicy`，直接上傳到 Gateway，並讀回生效的雜湊。
4. **額度**：顯示 `totalCap − 鏈上已用 − 預留`。預留在 `settleDeadline` 前不會釋放，要說明這也會影響擁有者自己的出金。
5. **撤銷與停用**：
   - 緊急停用：把政策的允許清單清空，不需要 gas；
   - 撤銷：簽 `RevokeMandate`，由 Gateway 代送或自己送出；尚未登記的委託也可以撤銷。
6. **揭露**：第 2 節全部項目。

---

## 8. 部署與遷移

- **測試網重新部署（D21）**，連帶影響：
  - `DepositRouter`（`vault` 是 immutable）；
  - `Solver`（建構時綁定 Vault）；
  - 來源鏈的 `SourceRouter`（`destinationSolver` 是 immutable）；
  - Registry、Dispute 與質押；
  - 前端、SDK 與伺服器 `.env` 的地址設定。
- **舊部署的收尾**：先以 `soak.js start --no-driver` 讓舊憑證結清，再停用。舊 Vault 上的政策、委託與待簽請求全部失效，擁有者要重新簽。
- **回歸**：t01～t07 全部重跑，新增 t08（第 9 節）。
- 主網的 UUPS 升級不在本次範圍（D17、D21）。

---

## 9. 驗收

| 編號 | 標準 |
|---|---|
| AC-1 | 鏈上：任何 calldata 都不超過 `totalCap`；失敗的項目不累計額度；搶先登記失敗；已撤銷或過了 `registerBy` 的委託不能登記 |
| AC-2 | 撤銷：超出界線的憑證，結算被拒；撤銷交易上鏈後，Gateway 立即拒絕附署；相關會話停止 |
| AC-3 | Exit：委託憑證的挑戰受額度限制；額度不足的單筆略過；撤銷後可以釋放 |
| AC-4 | 預留：並行簽發不超過總額；Indexer 處理兩個事件之間沒有空窗；回報 0 與雙簽都不會讓其他已附署的憑證被拒 |
| AC-5 | 政策：沒有政策就拒絕；被入侵的代理服務無法讓 Gateway 繼續使用舊政策；清空允許清單後立即停止簽發 |
| AC-6 | 會話：委派金鑰不能替擁有者本人簽的憑證簽 `SessionKey` |
| AC-7 | 相容：未宣告支援的供應商不會收到委託憑證；被拒時不自動重開 |
| AC-8 | Gateway 停機時，供應商能以既有格式的證據包自行結算委託憑證 |
| AC-9 | Solidity、後端、SDK、前端的向量一致，包含新型別 |
| AC-10 | t08 攻擊清單，每一項都要失敗：<br>• 只用委派金鑰付給清單外的供應商<br>• 撤銷後簽發<br>• 搶先登記<br>• 登記擁有者已撤銷的委託<br>• 重送失敗項目燒掉額度<br>• Exit 時灌入大量挑戰<br>• 雙簽吃掉其他供應商的額度<br>• 代理服務扣住新政策<br>• Email 錢包簽委託 |

---

## 10. 待決事項

1. `REVOKE_GRACE`、`MAX_MANDATE_DURATION`、`MAX_CLOCK_SKEW` 的數值，要依 Indexer 延遲的實測與 Exit 可用性確定。
2. **委託憑證要不要使用比 3600 秒更短的最長 TTL**：可以縮小撤銷空窗，代價是憑證效期變短。
3. **鏈上供應商清單**：要不要在委託中加 Merkle root，讓「Gateway 與代理服務同時被入侵」時仍有限制。
4. **代送爭議（`disputeFor`）**：要不要用合約變更支援，讓沒有 ETH 的擁有者也能發起爭議。
5. **仲裁原則**：委託有效時，「代理未經授權」不構成退款理由；但撤銷後、仍在寬限內簽發的憑證，算不算「委託有效」，要明確規定。
6. **代理服務出口 IP 的限流配額**，以及它和「無須許可」原則的關係。
7. **Claude 的自訂 connector**：委託模式要求預先核可的 redirect，和 Claude 的 connector 實際使用的 redirect 是否相容。

---

## 11. 審查處理（第三版的兩份審查中，與委託有關的項目）

| 來源 | 問題 | 處理 |
|---|---|---|
| 合約 H-1 | 已用額度在其他檢查之前寫入，失敗也不回滾 | 第 4.2 節第 4 點：在入帳處才寫入；AC-1 |
| 合約 M-1 | 搶先登記委派地址 | 第 4.1 節：`DelegateAcceptance`、`delegate ≠ owner` |
| 合約 M-2 | 簽了未登記的委託無法撤銷，營運方可以挑選要登記哪一份 | 第 4.4 節：撤銷尚未登記的委託；`registerBy`；每次換新金鑰 |
| 合約 M-3 | 委派金鑰可以替擁有者的憑證簽 `SessionKey` | 第 4.3 節 |
| 合約 M-4 | 額度部分用掉時，Exit 保留過多 | 第 4.6 節：揭露（決定 6） |
| 合約 M-5 | 挑戰額度的累計方式沒寫清楚 | 第 4.6 節：只計仍有效的挑戰；額度不足的單筆略過 |
| 合約 M-6 | 回報 0 的憑證讓預留失準 | 第 5.1 節：預留保持到 `settleDeadline` |
| 合約 M-7 | 委託沒有絕對時間上限 | 第 4.1 節第 3 點 |
| 合約 L-1 | 原因碼語意改變 | 第 4.2 節：查不到委託時維持 5 號 |
| 合約 L-2、接縫 高-3 | 兩個事件分開提交，造成預留空窗 | 第 5.1 節：同一筆交易累加；預留從憑證表計算 |
| 合約 L-3 | 兩者同時被入侵時，撤銷空窗內仍可簽發 | 第 2 節第 4 點；第 10 節第 2 點 |
| 合約 L-4 | 挑戰與結算不能共用同一組檢查 | 第 4.6 節：view 函式只做靜態檢查 |
| 合約 L-5 | 登記的冪等與代送預算 | 第 4.1 節、第 5.5 節 |
| 合約 L-6 | 合約大小與 storage layout | 第 4.7 節 |
| 合約 L-7 | 擁有者可以有多份委託 | 第 2 節第 1 點 |
| 接縫 高-1 | 政策的上傳與版本 | 第 5.3 節 |
| 接縫 高-2 | Email 錢包 | 第 2 節第 3 點；第 7 節第 1 點 |
| 接縫 中-1 | 既有驗證者不相容；重試會鎖住資金 | 第 5.4 節 |
| 接縫 中-2 | 限流 | 第 5.5 節 |
| 接縫 中-4 | `latest` 讀取的位置 | 第 5.2 節第 1 點 |
| 接縫 中-5 | 停用會話的訊號；`GET /mandates` 改公開 | 第 6 節第 5 點；第 5.5 節 |
| 接縫 中-6 | OAuth 釣魚 | 第 6 節第 6 點 |
| 接縫 低-1～6、8、9 | `/x402/settle` 的分界、`payer` 的語意、紀錄欄位、單一帳本、代送預算、重新部署的範圍、D24 的邊界、預留的釋放時間 | 第 5.2、5.4、5.1、5.5、8 節；D24 的補充在規劃（一）第 8 節 |
