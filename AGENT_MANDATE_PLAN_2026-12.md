# 代理付款規劃（二）：支出委託與自主付款（2026-12-01，第四輪審查完成 2026-12-03）

> **狀態：設計定案（2026-12-03）：功能性問題已依第四輪審查改文，第 10 節七項已依建議定案（決定 9），編譯原型已完成。開工前提仍是規劃（一）A3 通過；第 10 節第 1、2 點的數值於實作時實測確認。** 這一份需要修改合約（Vault、ExitManager）、會話協議（§15）與 Gateway。
> 開工前提仍是規劃（一）：[AGENT_APPROVAL_PLAN_2026-12.md](AGENT_APPROVAL_PLAN_2026-12.md)（代管的代理服務加每張憑證確認）已實作，並通過測試網驗收 A3。
> 本文件取代該規劃第三版中的委託部分，並依第三版的兩份審查修訂，處理方式見第 11 節；第四輪審查見第 11.1 節（R4-H-1、R4-H-2 依決定 8 不處理，其餘功能性問題已改入本文各節）。
> 基準：`FP` 分支 `4031117`（規劃（一）已實作的狀態；第四輪審查依此核對程式）。協議規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準。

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
| 6 | Exit 的保留額：憑證實際金額小於 `maxCap` 時多保留的部分不另外處理，揭露即可（第 4.6 節）（預設，可再議）。**（2026-12-03 審計 20261203 第 2、3 項修訂：不再有逐份委託的 `totalCap` 額度上限，委派挑戰與本人簽的一樣保留全額 `maxCap`，見第 4.6 節）** |
| 7 | 爭議的 gas：先揭露「擁有者沒有 ETH 就不能發起爭議」；代送爭議列為待決（第 10 節） |
| 8 | （2026-12-03）本專案是大學專題，不是營利服務：服務集中在同一台主機（R4-H-1）與委派金鑰不分授權家族（R4-H-2）都不處理，只在第 2 節揭露；審查重點放在功能正確性 |
| 9 | （2026-12-03）第 10 節七項全部依第四輪審查的建議定案；第 3 點不加鏈上供應商限制（不做 Merkle root，本階段也不加 `provider` 欄位），第 7 點沿用規劃（一）的同意頁、不另外要求錢包簽同意。另確認三條補充規則：原因碼 16 `MANDATE_TIME_BOUND`（永久）、政策 `version` 必須等於現行版本加 1、`registerBy` 預設為簽名後 1 小時 |
| 10 | （2026-12-03，審計 20261203 第 2、3 項；使用者選定選項 A）Exit 挑戰的「逐份委託額度上限」（`_outstandingByMandate`）與「額度用完即提早釋放」取消，改為「委派挑戰保留全額 `maxCap`；只在委託已撤銷且超出撤銷界線時提早釋放」（第 4.6 節）。僅經 Foundry 單元測試驗證，尚未在測試網驗證 |

---

## 2. 信任範圍（要揭露）

1. **營運方的上限**：擁有者所有有效委託的 `totalCap` 加總，不是單一份。在這個總額內，營運方只能付給 Gateway 上擁有者政策允許的供應商。
2. **Gateway 與代理服務同時被入侵**：允許清單會失效，最壞損失仍以委託總額為上限，由合約保證。
3. **Email 錢包**：主控台的程式能決定要不要跳出簽名確認畫面，所以「只有外部錢包可以簽委託」這條規則，只對誠實的主控台有效。
   - Email 錢包使用者對主控台與營運方的信任，本來就涵蓋整個帳戶（見規劃（一）第 2.2 節）；
   - 委託功能不會讓這件事變得更好，所以不提供給 Email 錢包。
   - 被入侵的主控台同樣能讓擁有者簽下不想要的委託或政策（`AgentPolicy` 的 `policyHash` 涵蓋的欄位，錢包看不到內容，第 5.3 節）；這屬於同一個信任範圍。
4. **撤銷的空窗**：
   - Gateway 在撤銷交易上鏈後就不再附署；
   - 鏈上保證的界線是 `expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` 的憑證仍可結算，最晚到 `revokedAt + 5 小時 + REVOKE_GRACE`；
   - Gateway 也被入侵時，撤銷後這段時間內仍可能簽出新的短效憑證，金額以剩餘總額為上限。
   - 合約看不到簽發時間，只看 `expiresAt`：入侵者可以任意回填較早的 `expiresAt`，所以窗口的終點只取決於「結算總期間 4 小時」加上界線，縮短憑證 TTL 縮不了多少（第 10 節第 2 點）。
   - 委託**自然到期**後也有同樣的窗口：`expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` 的憑證仍可結算，最晚到 `m.expiresAt + 5 小時`。
5. **緊急停用**：擁有者把 Gateway 上的政策改成「允許清單為空」，不需要 gas、立即生效（第 5.3 節）。鏈上撤銷是第二道防線。
6. **已用額度不回沖**：爭議退款與雙簽補償會回到擁有者的帳戶，但委託額度不會恢復。
7. **兩道防線在目前的部署下不是獨立的**（第四輪審查 R4-H-1）：
   - 規劃（一）決定 4 把代理服務、Gateway、PostgreSQL 放在同一台主機；Gateway 的附署金鑰是環境設定中的本機金鑰（`Backend/src/signer/index.js`），代理服務的資料金鑰以本機檔案的主金鑰包裝（`agent-service/src/crypto/envelope.js`），沒有 KMS 或 HSM；
   - 所以「Gateway 與代理服務同時被入侵」在這個部署下就是**一台主機被入侵**，不是兩個獨立事件。允許清單與政策只擋得住「只有代理服務被入侵」的情況；主機被入侵時，擁有者唯一的保證是合約強制的 `totalCap`、單張上限與期限；
   - 因此委託的**預設值要保守**（總額小、期限短，見第 10 節第 1 點），主控台揭露要用這個說法，不能寫成有兩道獨立的防線。
8. **供應商的風險**（第四輪審查 R4-M-7）：委派簽名的憑證在 Gateway 失常或被入侵時，可能因委託已撤銷、已到期或額度被其他憑證用完而無法結算（原因碼 11～16，見第 4.2 節；其中 13 是暫時性，其餘是永久的），損失由供應商依 D22 承擔。Exit 挑戰：委派簽名的挑戰保留全額 `maxCap`，只有確定結算不了的（委託已撤銷且超出撤銷界線、額度已用完）才被略過，被略過的憑證之後仍可用擁有者本人的簽名挑戰（第 4.6 節；2026-12-03 審計 20261203 第 2、3 項，原「因額度上限被略過、要重新挑戰」的設計已取代）。誠實的 Gateway 以額度占用（第 5.1 節）避免這種情況；供應商可用 SDK 的 `checkOnChain` 讀委託狀態，但那只是輔助，不是保證。
9. **`exact` 不受委託約束**（D23）：委託只涵蓋 `settle402-batch` 的 `LockAuthorization`。`exact` 的款項來自擁有者錢包，委派金鑰簽不出擁有者的 EIP-3009；代理服務在委託模式下遇到只收 `exact` 的供應商，一律改走規劃（一）的每張確認。委託的 `totalCap` 因此也不限制 `exact` 的支出，主控台額度頁要分開顯示。
10. **委託模式下的爭議證據**（第四輪審查 R4-M-4）：擁有者沒有逐張簽名，憑證與 `SessionKey` 都是委派金鑰簽的；爭議的主要證據是供應商簽的 Receipt，加上委託（擁有者簽名、委派簽名）與其登記交易，代理服務的證據包 v2（第 5.4 節）把這些放在一起。「擁有者沒有授權這張憑證」不構成退款理由（第 10 節第 5 點）。規格 §15.1 的信任前提原本寫「擁有者簽 `sessionKeyGrant`」，實作時改寫為「擁有者簽 `SpendingMandate`，或由已登記的委派金鑰簽憑證與會話授權」。

---

## 3. 型別

所有型別都使用 domain A（`X402Types.domainSeparator`，名稱 `X402`，綁定 chainId 與 Vault）。

| 型別 | 簽名者 | 欄位 |
|---|---|---|
| `SpendingMandate` | 擁有者 | `owner, delegate, maxPerLock, totalCap, validAfter (uint64), expiresAt (uint64), registerBy (uint64), salt`；`maxPerLock`、`totalCap` 的型別為 `uint256`，登記時要求非 0 且不超過 `uint96` 最大值（約 7.9×10^22 USDC，儲存打包，第 4.1 節） |
| `DelegateAcceptance` | 委派金鑰 | `{ mandateHash }`：proof of possession |
| `RevokeMandate` | 擁有者 | `{ SpendingMandate mandate }`：巢狀結構，錢包會顯示委託內容 |

- `mandateHash` 是完整的 EIP-712 digest（含 domain），所以不同鏈或重新部署之間不會撞名。
- **型別版本化**：`SpendingMandate` 的型別字串與欄位順序一經定案就不再修改。日後要加欄位（例如第 10 節第 3 點的 `provider`），用新的型別名稱（例如 `SpendingMandateV2`）與新的 mapping，舊委託與已簽名的內容不受影響；主網的 UUPS 升級（D21）才不會破壞 storage layout。
- `AgentPolicy`（第 5.3 節）使用代理政策自己的 domain。

---

## 4. 合約

### 4.1 登記：`registerMandate(mandate, ownerSig, delegateSig)`

任何人都可以代送。函式受 `whenNotPaused` 限制：登記是新增一項支出授權，不是資金進出，`pause()` 是事件應變的工具；撤銷與結算不受 pause 影響（D16）。因此 pause 期間連冪等的重送也會 revert，代送者視為失敗，解除 pause 後再送。

**檢查順序**（R4-M-8；`h` 由傳入的 `mandate` 算出，已涵蓋全部欄位）：

1. **已登記**（`mandates[h].owner != 0`）：直接回傳成功、不 revert、不寫任何狀態、不再驗簽。因為 `h` 相同就表示內容完全相同。這一步必須在「已撤銷」之前，冪等才成立：已登記又已撤銷的委託重送也回傳成功，實際狀態看 `MandateRegistered` 與 `MandateRevoked` 事件。
2. **已撤銷**（`revokedAt[h] != 0`）：revert。尚未登記的委託也可以先撤銷，見第 4.4 節。
3. **簽名**：`ownerSig` 由 `mandate.owner` 簽；`delegateSig` 由 `mandate.delegate` 對 `mandateHash` 簽（DelegateAcceptance）。
4. **欄位**：`owner ≠ 0`、`delegate ≠ 0`、`delegate ≠ owner`；`maxPerLock`、`totalCap` 非 0、不超過 `uint96` 最大值，`maxPerLock ≤ totalCap`。
5. **時間**：
   - `block.timestamp ≤ registerBy`；
   - `validAfter < expiresAt`；
   - `block.timestamp < expiresAt`（不登記已過期的委託）；
   - `expiresAt ≤ block.timestamp + MAX_MANDATE_DURATION`。
   
   **`validAfter` 不限制過去**（R4-L-1）：委託的時間上限由 `registerBy` 與 `expiresAt ≤ now + MAX_MANDATE_DURATION` 提供。`validAfter` 設得早，只是讓「已生效」更早成立，不會延長委託：期間的終點仍是 `expiresAt`，所以不再需要 `validAfter ≥ block.timestamp − MAX_CLOCK_SKEW` 這條，連同常數 `MAX_CLOCK_SKEW` 一併刪除。`validAfter` 設在未來是允許的，但受 `validAfter < expiresAt ≤ now + MAX_MANDATE_DURATION` 限制。簽名到登記之間的窗口完全由 `registerBy` 決定（主控台的預設見第 7.2 節）。
6. **`delegateMandate[delegate]` 尚未使用**：一把金鑰只能登記一次，即使撤銷或過期也不能再用。

成功時寫入 `mandates[h]` 與 `delegateMandate[delegate] = h`，並發出 `MandateRegistered`，事件帶完整欄位（含 `registerBy` 與 `salt`，讓任何人能重算雜湊）。簽名不放進事件，留在登記交易的 calldata（Indexer 取用，第 5.1 節）。

搶先登記：攻擊者沒有委派金鑰，就簽不出 `delegateSig`，所以搶不到別人的委派地址。

**儲存打包與型別版本（R4-M-8）**：

| 儲存 | 內容 |
|---|---|
| `mandates[h]`（`MandateV1`，2 個 slot） | slot 0：`owner`（20 bytes）、`validAfter`（uint64）；slot 1：`expiresAt`（uint64）、`maxPerLock`（uint96）、`totalCap`（uint96）。`delegate` 不存（結算與挑戰都由 `delegateMandate[簽名者]` 找到 `h`，不需要反查）；`registerBy` 與 `salt` 只參與雜湊與事件，不存。編譯原型以這個配置實測（第 4.7 節） |
| `mandateSpent[h]` | 獨立 mapping，`uint256`，毛額（含手續費）；每筆委託結算寫一次 |
| `revokedAt[h]` | 獨立 mapping，`uint64`；與「尚未登記就撤銷」共用，不依賴 `mandates[h]` |
| `delegateMandate[delegate]` | `bytes32` |

- 一筆委託結算多讀 5 個 slot（`delegateMandate` 1、`mandates` 2、`revokedAt` 1、`mandateSpent` 1），多寫 1 個 slot（`mandateSpent`）、多發 1 個事件；一般結算完全不讀這些。實測 gas 見第 4.7 節。
- 考慮過但不採用：把 `revokedAt` 與 `mandateSpent` 打包在同一個 slot 可少 1 次冷讀，但撤銷要讀改寫、與「尚未登記就撤銷」的獨立 mapping 衝突，省下的約 2k gas 不值得。
- `MandateV1` 的欄位順序不改；新欄位用新型別與新 mapping（第 3 節）。`check-storage-layout` 涵蓋這些新變數。

### 4.2 結算：`_trySettle` 的委託分支

1. **還原出的簽名者等於 `auth.user`**：走原本的流程，完全不變。
2. **否則查 `delegateMandate[簽名者]`**：
   - **查不到**：回 `R_INVALID_USER_SIG`（5），與既有語意相同；
   - **查到委託 `m`**：只做「比較」，不寫入任何狀態，依下表的順序檢查，第一個不符的就是回傳的原因碼。
3. 其餘檢查照舊：圈存附署、供應商簽名、階段一的結算附署、餘額。
4. **在實際入帳的同一處**（`Vault.sol:345-351`：餘額檢查之後、`_userBalances[auth.user] -= amount` 同一段）才寫入 `mandateSpent[h] += amount`（毛額，含手續費）。
   - 任何失敗都不會累計額度；`R_INSUFFICIENT_BALANCE` 重送也不會重複累計。
5. **事件與順序**：先發 `DelegatedSettlementApplied(bytes32 indexed macaroonId, bytes32 indexed mandateHash, address indexed owner, uint256 amount, uint256 spentAfter)`，再照舊發 `SettlementItemApplied`。
   - `spentAfter` 是寫入後的 `mandateSpent[h]`；每筆 `amount > 0`（`amount == 0` 在更早的檢查就以 `R_INVALID_AMOUNT` 拒絕），所以同一份委託的 `spentAfter` 嚴格遞增。Gateway 以它作為已用額度的鏡像（第 5.1 節），與 Gateway 有沒有對應憑證無關。
   - 先發 `DelegatedSettlementApplied` 是刻意的：Indexer 依 logIndex 順序套用，已用額度先上升、憑證之後才轉成 POSTED，額度占用不會出現空窗（最多短暫重複計算，方向保守）。

**原因碼**（從 11 起編；R4-M-7、R4-M-8）：

| 順序 | 檢查 | 不符時的原因碼 | 性質 |
|---|---|---|---|
| 1 | `m.owner == auth.user` | 11 `MANDATE_OWNER_MISMATCH` | 永久 |
| 2 | `auth.maxCap ≤ m.maxPerLock` | 12 `MANDATE_CAP_PER_LOCK` | 永久 |
| 3 | `auth.expiresAt > m.validAfter`，而且 `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` | 16 `MANDATE_TIME_BOUND` | 永久 |
| 4 | 已撤銷時，`auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` | 14 `MANDATE_REVOKED_BOUND` | 永久 |
| 5 | `amount ≤ m.totalCap − mandateSpent[h]` | 15 `MANDATE_TOTAL_EXCEEDED` | 永久（已用額度只增不減） |
| 6 | `block.timestamp ≥ m.validAfter` | 13 `MANDATE_NOT_YET_VALID` | **暫時**（區塊時間追上就會成立，可重送到 `settleDeadline`） |

- 永久原因排在暫時原因之前：一張同時違反 15 與 13 的憑證，重送也不會成功，要回報永久的那個。
- 16 是原審查表沒有的編號：憑證的有效期落在委託期間之外，永遠不會成立，不能併入 13（會被當成可重送）。
- **三份原因碼表要同步**（實作時一併改）：`Backend/src/chain/abis.js:23-34`、`Backend/sdk/provider/settle.js:42-53`（`REJECT_REASONS`，另見第 5.6 節的 `FINAL_REASONS`）、協議規格 §5 的原因碼表（`Backend/docs/Protocol_Spec_v3.md` 約 135-143 行）；`settlementPoster.js:42` 的 `R` 常數也加上新碼。

**算術一律寫成不會溢位或下溢的比較**，例如 `amount > total − spent`、`expiresAt > validAfter`。任何惡意輸入都只讓單筆被拒，不會讓整批 revert。

**不變量**：`mandateSpent[h]` 等於這份委託所有 `DelegatedSettlementApplied.amount` 的總和（也等於這份委託所有 `SettlementItemApplied` 金額的總和）；同一份委託的 `spentAfter` 嚴格遞增。

### 4.3 會話協議（規格 §15）

- `SessionKey` 的簽名者，**必須等於這張憑證 `LockAuthorization` 的簽名者**：
  - 擁有者本人簽的憑證，由擁有者簽 `SessionKey`；
  - 委派簽的憑證，由同一把委派金鑰簽。
- 供應商可以從 `userSignature` 還原出簽名者，不需要改型別。
- 委派金鑰因此不能替擁有者自己簽的憑證綁定會話。

### 4.4 撤銷

- `revokeMandate(SpendingMandate m)`：要求 `msg.sender == m.owner`，**已登記或尚未登記的委託都可以撤銷**（`revokedAt` 是獨立的 mapping，不依賴委託已登記）。
- `revokeMandateFor(SpendingMandate m, ownerSig)`：任何人都可以代送，不需要 Gateway（第 7.5 節的腳本）。
- `revokedAt[h]` **只寫第一次**；撤銷不受 pause 影響（D16）；發出 `MandateRevoked(mandateHash, owner, revokedAt)`。尚未登記就撤銷時，鏈上只有雜湊與擁有者；Indexer 與 `GET /mandates` 要記錄這種雜湊（第 5.1 節，R4-L-8）。
- `registerMandate` 遇到已撤銷的雜湊就拒絕（順序見第 4.1 節：已登記者先回傳成功，再檢查是否已撤銷）。這樣擁有者簽了卻不想用的委託，可以事先作廢，營運方也無法挑選要登記哪一份。
- 主控台每次重簽都換一把新的委派金鑰。

### 4.5 常數（待實測確定，第 10 節）

| 常數 | 暫定值 | 用途 |
|---|---|---|
| `REVOKE_GRACE` | 10 分鐘 | 涵蓋 Gateway 讀到撤銷的延遲與時鐘誤差 |
| `MAX_MANDATE_DURATION` | 30 天 | 委託最長期間，也界定 Exit 最長被卡住的時間 |

`MAX_CLOCK_SKEW` 已刪除（第四輪審查 R4-L-1，第 4.1 節）。

### 4.6 Exit

> **2026-12-03 審計 20261203 第 2、3 項（使用者選定選項 A「簡化」）取代了本節原本的額度設計。** 原設計（R4-M-1）的「同一次 Exit、同一份委託的挑戰保留額加總不超過 `totalCap`」
> （`_outstandingByMandate`、略過原因 2）有兩個問題：被略過的憑證少保留（第 3 項）；而與其搭配的「`totalCap − mandateSpent == 0` 即提早釋放」，擁有者可在綁定供應商持有的本人簽名憑證之後，
> 自己用完陷阱委託的額度，把該憑證的保留額釋放（第 2 項）。現行規則如下；下方標示「已取代」的段落只保留為設計歷史，以現行規則與協議規格 §3 為準。

- `ExitManager._validateChallenge` 加上委託分支。Vault 提供**一個** view 函式 `delegatedChallengeView(auth, sig)`，一次回傳 ExitManager 需要的全部資料，避免每筆委派挑戰 3 次跨合約呼叫（編譯原型的發現）：
  - 回傳 `(reason, mandateHash, exhausted, revokedBeyondBound)`：靜態檢查的結果與 `mandateHash`（委託存在、擁有者 11、`maxPerLock` 12、**憑證期限落在委託期間內** 16；這幾項不依賴 `block.timestamp`，結果不會隨時間改變）、
    `exhausted`（`mandateSpent ≥ totalCap`）、`revokedBeyondBound`（委託已撤銷且這張憑證超出撤銷界線）。不回傳 `totalCap`。

  時間與額度依情境分別判斷：
  - **挑戰時**不要求 `block.timestamp ≥ validAfter`，因為之後結算時可能成立；
  - **保留額**：委派挑戰與本人簽的一樣保留**全額 `maxCap`**，不受委託 `totalCap` 限制，沒有逐份委託的額度記帳；
  - **略過、不 revert、不標記為已挑戰**（發 `MandateChallengeSkipped`）只有兩種：`revokedBeyondBound`（`why` = 1，之後必定結算不了，原因碼 14）、`exhausted`（`why` = 3，再也結算不了任何憑證）；
    `why` = 2（原額度上限略過）已停用、不再發出。被略過的憑證之後仍可用擁有者本人的簽名挑戰；
  - 狀態：`_challengeMandate[exitId][macaroonId]`（`bytes32`）記錄挑戰所屬的委託（供釋放判斷），不擴充 `ChallengeInfo`。
- **可釋放的條件**（`releaseChallenges`）：
  - 原本：已結算、已過結算期限；
  - 委派挑戰另加：委託已撤銷，而且這張憑證超出撤銷界線。挑戰紀錄的 `settleDeadline` 是 `expiresAt + 4 小時`，所以界線可由它換算：`settleDeadline > revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`，不需要新增欄位。
    換算可靠的前提是挑戰時已檢查 16。撤銷界線只依撤銷時刻，擁有者無法事後移動；
  - 由 Vault 的 `mandateReleasable(mandateHash, settleDeadline)` 提供，ExitManager 只呼叫它；
  - **額度用完不提早釋放**（已取代：原設計有「`totalCap − mandateSpent == 0` 時釋放」，審計 20261203 第 2 項）。
- **揭露（決定 6 與凍結上限）**：
  - 多保留：憑證的實際金額可能小於 `maxCap`，多保留的部分仍在 Vault 裡，只是暫時不能領，沒有損失；
  - 附署金鑰與委派金鑰同時被入侵時，灌入的挑戰合計可保留到**整筆 Exit 金額**（不再有 `totalCap` 上限），直到各憑證的結算期限，或擁有者撤銷委託為止；
    撤銷後，超出界線的挑戰立即可釋放，界線內的最晚在撤銷後約 5 小時 10 分到期。只造成延遲、不造成損失；前提是擁有者能在 Gateway 停機時撤銷（第 7.5 節、AC-11）；
  - 原「略過造成少保留、供應商要重新挑戰」的風險已不存在（被略過的都是確定結算不了的憑證）。
- **Gateway**：擁有者有 Exit 進行中時，停止一切簽發（既有的 `assertNoActiveExit`）。
- 依規格 §3，Exit 前簽發的憑證本來就會在可領取前結算或消滅。挑戰路徑只處理 Exit 之後仍被簽發的情況（例如 Indexer 落後），不是主要的防線。規格 §3 的挑戰段落在實作時依本節更新。

### 4.7 驗收工具

- **測試**：單元、fuzz、不變量：
  - 任何 calldata 都不超過 `totalCap`；
  - 以各種失敗原因重送 N 次，`mandateSpent` 都不變；
  - 搶先登記失敗；
  - 已撤銷的委託不能登記；已登記的委託重送回傳成功（含已撤銷者）；
  - pause 期間不能登記，撤銷與結算照常；
  - Exit 挑戰：委派挑戰保留全額 `maxCap`，不受 `totalCap` 限制；撤銷且超出界線、額度用完者略過（不 revert、不標記為已挑戰，之後仍可用本人簽名挑戰）；只有撤銷且超出界線的挑戰可提早釋放，額度用完不釋放；不會讓整批 revert。（2026-12-03 審計 20261203 第 2、3 項取代原「Exit 挑戰受額度限制」；僅經 Foundry 單元測試驗證）
- **大小**：`forge build --sizes`，必須低於 24,576。實測見下方的編譯原型結果。
- **編譯可行性（R4-M-8）**：`foundry.toml` 沒有 `via_ir`、`optimizer_runs = 200`；`_trySettle` 已有 10 個以上的區域變數，再加委託分支有 stack too deep 的風險。設計定案前先做只含委託分支的編譯原型：委託檢查拆成獨立的私有函式 `_checkDelegated(auth, signer, amount) returns (uint8 reason, bytes32 mandateHash)`，`_trySettle` 只呼叫它並依 `reason` 處理。要確認的是：不開 `via_ir` 能否編過（若不行，優先拆函式；開 `via_ir` 會改變所有合約的 bytecode 與 gas，要重跑全部測試與 storage layout 檢查）、Vault 的 bytecode 大小、一般與委託結算的 gas。

  **編譯原型結果（2026-12-03）**：在 scratchpad 的 `foundry/` 複本上實作第 4.1～4.6 節（repo 的 `foundry/` 未修改、未部署），`optimizer_runs = 200`、不開 `via_ir`。這是可行性驗證，沒有做 fuzz、不變量、fork 測試或安全審查。

  | 項目 | 修改前 | 原型 | 差距 |
  |---|---|---|---|
  | Vault 部署後大小 | 17,910 bytes | 22,486 bytes | +4,576；距 24,576 只剩 2,090 |
  | ExitManager 部署後大小 | 10,168 bytes | 11,706 bytes | +1,538 |
  | `forge test` | 320 通過、4 略過（fork） | 339 通過、4 略過 | 新增 19 個委託測試，既有測試全部通過 |

  每筆結算 gas（`postSettlement` 的執行 gas，量法照 `GasBenchmark.t.sol`）：

  | 情境 | 擁有者簽 | 委派簽 | 差距 |
  |---|---|---|---|
  | 1 筆，冷儲存 | 142,383 | 172,403 | +30.0k |
  | 20 筆，同一份委託 | 77,767 | 84,158 | +6.4k（+8%） |
  | 20 筆，各自不同的擁有者與委託（最差） | 123,729 | 158,931 | +35.2k（+28%） |

  - 擁有者簽的路徑沒有退步（`GasBenchmark` 的 same_20、distinct_20 與修改前相差不到 0.1%）。
  - 增量來自：第一次寫入 `mandateSpent`（0 變非 0，約 22k）、5 次冷讀、`DelegatedSettlementApplied` 事件（約 2.5k）。D19 的批次大小以最差情境估，每批可容納的筆數約少 28%。
  - `registerMandate` 約 98.9k gas（含兩次 ecrecover）；`revokeMandateFor` 約 36.7k。Exit 挑戰的 gas 未量。
  - **Stack too deep**：
    - Vault 的 `_trySettle`：**沒有發生**。拆成私有函式 `_checkDelegated` 或直接寫進 `_trySettle` 都能編譯；保留拆函式的寫法。
    - ExitManager 的 `_accumulateChallenges`：**發生了**（迴圈內加入委託額度判斷，參數有 3 個 calldata 陣列）。把單筆挑戰的邏輯拆成 `_challengeOne(...)`、迴圈只呼叫它之後就能編譯。**實作時照這個寫法。**
  - **不需要 `via_ir`**。試開 `via_ir` 的結果：編譯從約 15 秒變成約 1 分 45 秒；Vault 縮小到 18,446 bytes、gas 少 1～2%；但 4 個既有測試失敗（Dispute 72 小時窗口邊界、Registry 爭議窗口內不能解除質押、Vault `withdrawFor` 的兩個 revert 參數），原因未查明。不採用。
  - **Vault 的大小餘裕只剩約 2 KB**：之後再加功能（例如第 10 節第 3 點的 `provider` 欄位）要先量大小；不夠時的選項是把委託的 view 函式移到獨立的唯讀合約，或採用 `via_ir`（要先解決上述 4 個測試）。
  - 原型發現並已改進本文的設計問題：委託 slot 打包改成 2 個（第 4.1 節）；ExitManager 改用單一 view（第 4.6 節）；略過造成的少保留（第 4.6 節；**已取代**：2026-12-03 審計 20261203 第 3 項改為全額保留，不再有額度上限略過）；靜態檢查納入 16，使 `settleDeadline` 的換算可靠（第 4.6 節）。原因碼 16 與「13 只代表暫時性」和本文第 4.2 節一致。
- **gas**：在 `foundry/test/GasBenchmark.t.sol` 新增委託結算的案例，量測一般與委託結算（含第 4.1 節列出的額外讀寫與事件）的每筆 gas 差距，重估批次大小（D19；`SettlementItem` 的 calldata 不變）；再以 Base Sepolia 實測。
- **storage**：`check-storage-layout` 涵蓋 Vault 與 ExitManager，含第 4.1、4.6 節新增的 mapping。
- 不授予任何新角色（D10）；只支援 EOA（D12）。

---

## 5. Gateway

### 5.1 委託的鏡像、額度占用與對帳

- Indexer 處理 `MandateRegistered`、`MandateRevoked` 與 `DelegatedSettlementApplied`；新資料表 `SpendingMandate`（migration `0012`）：委託欄位、`ownerSignature`、`delegateSignature`、`registerTxHash`、`registerBlock`、`revokedAt`、`used`（已用額度鏡像）、`pausedReason`。
  - 兩份簽名不在事件裡，Indexer 從登記交易的 calldata 解出（供證據包 v2，第 5.4 節；擁有者自己送出的登記也一樣）。
  - **尚未登記就被撤銷的雜湊**（只有 `MandateRevoked`、沒有 `MandateRegistered`）也要記錄：建立只有雜湊、擁有者與 `revokedAt` 的列，標示「未登記」；`GET /mandates?owner=` 一併列出（R4-L-8）。
- `MacaroonTicket` 加三個欄位：`mandateHash`、`signerAddress`、`mandateReleasedAt`（零回報的釋放標記，見下）。稽核紀錄標記委派簽發。
- **已用額度 `used`**：鏡像鏈上 `mandateSpent`，**只由 `DelegatedSettlementApplied.spentAfter` 更新**，取 `used = max(used, spentAfter)`（R4-M-2）。
  - `SettlementItemApplied` 只更新憑證與帳本，不碰 `used`；因此「鏈下沒有對應憑證」的分支（`handlers.js:323-329`）與「EXPIRED／VOID 仍上鏈」的分支（`handlers.js:392-406`）發生的委託結算，也會因為 `spentAfter` 計入 `used`；
  - `spentAfter` 是鏈上的單調值，重送與重放不會讓它變小；重組（D20 之下很少見）依既有的事件回溯機制還原後，以該委託仍有效的事件的最大 `spentAfter` 重算。
- **額度占用 `open`**：尚未反映在 `used` 的委託憑證的 `maxCap` 加總。一張憑證在下列狀態時計入，直到結案：
  - `LOCKED`；
  - `SETTLED` 而且 `onChainStatus` 不是 `POSTED`，**包括回報 0**（`onChainStatus = NONE`，`settlementService.js:177`）與尚未上鏈、自行結算尚未入帳；
  - 結案：`EXPIRED`、`VOID`、`POSTED`，或下面的零回報釋放。
  - 計算 `open` 時排除正在簽發的這一張（它還是 `PREPARED`）。
- **簽發條件**：`used + open + 這張的 maxCap ≤ totalCap`。
- **釋放時間**：
  - `LOCKED` 與未上鏈的 `SETTLED`：重用 `expiryCron` 的做法（`expiryCron.js:138-157`）：`settleDeadline` 早於 finality 區塊時間，而且 `chain.getSettlement` 查無鏈上紀錄，才轉成 `EXPIRED`／`VOID`（占用隨之消失）；有鏈上紀錄就等 Indexer 入帳；
  - **回報 0 的憑證**是 `SETTLED`、`onChainStatus = NONE`，`expiryCron` 目前不處理它：新增一輪掃描，條件是 `mandateHash` 不為空、`mandateReleasedAt` 為空、`settleDeadline` 早於 finality 區塊時間；鏈上查無紀錄就寫入 `mandateReleasedAt`（占用釋放），有紀錄（供應商另外自行送了鏈）就等 Indexer；RPC 讀取失敗的那一輪不釋放。
- **對帳**：
  - 用 `appliedBlock`（沒有死信的最高區塊，`Backend/src/indexer/status.js`），不用 `scannedBlock`：有缺口時 `scannedBlock` 會誤判已同步；只在沒有缺口時（沒有死信，`appliedBlock` 等於 `scannedBlock`）比對；
  - 讀取鏈上 `mandateSpent[h]` 在該區塊的值，與 `used` 比對；
  - 鏈上讀值大於鏡像時，以較大者為準（`used` 改為鏈上值），暫停該委託的簽發（`pausedReason`）並告警，下一輪對帳相符才解除；鏡像大於鏈上讀值也暫停並告警，但不自動調低；
  - `DelegatedSettlementApplied` 的 `owner` 引數會自動列入事件的相關帳戶（`handlers.js:67-103` 的 `decode`），這個事件成為死信時，擁有者的簽發依既有的 `SYNC_DEGRADED` 停止（`guards.js:24`）。
- **一份委託只能由一個 Gateway 帳本簽發**，要寫進規格。
- **還原備份（R4-M-6，低優先、實作時一併處理）**：偵測帳本回溯（鏈上 `mandateSpent` 大於鏡像、備份還原旗標）時，用既有的 `ReconciliationHold`（`guards.js:27-31`）暫停所有委託簽發，直到對帳完成且超過 `MAX_MACAROON_TTL + 4 小時`；細節見第 8 節。

### 5.2 簽發（沿用 `/auth/macaroon/prepare` 與 `/auth/macaroon`）

簽名者是登記給 `auth.user` 的委派金鑰時，依序：

1. **開 PG 交易之前**，以 `latest`、使用 `statusReadTimeoutMs` 讀撤銷狀態；讀取失敗或已撤銷就拒絕。
   - 這是只會拒絕的讀取，不是帳本來源，屬於 D20（Indexer 使用 safe）之外的例外，要寫明；
   - 交易期間撤銷才落地的情況，由 `REVOKE_GRACE` 涵蓋。
2. **重用全部既有檢查**：`assertAccountOperable`、`assertNoActiveExit`、`assertProviderExposure`；另外委託列的 `pausedReason` 不為空（第 5.1 節對帳）就拒絕。
3. **全域鎖順序（R4-L-6）**：憑證列（自己的那一列）→ 帳戶列 → `SpendingMandate` 列（`FOR UPDATE`）→ 供應商的 advisory lock。所有路徑都照這個順序，不可反向，任何路徑都不可以先持有委託列再去鎖帳戶列。
   - 簽發：現況已是憑證列 → 帳戶列 → advisory lock（`issuanceService.js:181-239`、`guards.js:60-65`），委託列插在帳戶列與 advisory lock 之間。
   - **Indexer 路徑要這樣安排**：`SettlementItemApplied` 現在先鎖憑證列（`handlers.js:305`），再經 `c.ledger` 鎖帳戶列（`handlers.js:173-183`）；它不更新委託列（第 5.1 節）。`DelegatedSettlementApplied` 的處理器先以 `ledger.lockAccount(owner)` 鎖帳戶列，再更新 `SpendingMandate` 列（用 `c.patch`，保留回溯所需的修改前的值）。`MandateRegistered`、`MandateRevoked` 只動委託列，不碰帳戶。
   - 對帳 worker 只更新委託列，不再去鎖帳戶列。
4. **時間與上限**：委託有效、`maxCap ≤ maxPerLock`，以及和合約相同的時間界線（`auth.expiresAt` 在 `(validAfter, expiresAt + MAX_MACAROON_TTL]` 內）；`validAfter` 尚未到就拒絕簽發。
5. **額度**（第 5.1 節）：`used + open + 這張的 maxCap ≤ totalCap`。
6. **政策**（第 5.3 節）：有生效中的政策，而且 `auth.provider` 在允許清單內、最近 60 分鐘這份委託的簽發張數未超過 `maxIssuedPerHour`、對這個供應商的張數未超過 `maxIssuedPerProviderPerHour`。

**`/x402/settle` 不簽發委託憑證**：委派簽的未簽發授權一律拒絕。委託的所有檢查放在 `issue()` 內，路由只是再擋一層。

### 5.3 政策（以 Gateway 為準）

- **`AgentPolicy`**：
  - 欄位：`{owner, mandateHash, version (uint64), issuedAt (uint64), allowedProviders (address[]), maxIssuedPerHour (uint32), maxIssuedPerProviderPerHour (uint32), policyHash}`；
  - **Gateway 實際執行的三項直接放進 typed data**：`allowedProviders`、`maxIssuedPerHour`、`maxIssuedPerProviderPerHour`，錢包可以顯示（R4-M-5）；`policyHash` 仍涵蓋代理服務執行的其他欄位（單次價格上限、exact 主機、每日次數、門檻條件），那部分在錢包只看得到雜湊，屬於第 2 節第 3 點的信任範圍（優先度低）；
  - **沒有 `agentId`**：原稿的 `agentId` 沒有定義，全 repo 也沒有任何程式或文件使用它（只出現在本文件）。Gateway 看不到「代理」，只看得到委派金鑰與委託，所以政策以 `(owner, mandateHash)` 為鍵；
  - domain：`{ name: "Settle402 Agent", version: "1", chainId, verifyingContract: Vault }`；
  - `policyHash` 是驗證並補完預設值後，依 RFC 8785 序列化的雜湊；
  - schema 放在 `Backend/sdk/common`，Gateway、代理服務、前端共用，並有共用向量。
- **上傳與讀回**：
  - `POST /policies`：由主控台直接送擁有者的簽名，不經代理服務；
  - Gateway 存進新資料表，記錄 `version`、`mandateHash` 與內容；
  - 主控台讀回目前生效的政策雜湊與 typed data 內的欄位，顯示給擁有者確認。
- **版本規則（R4-M-5）**：
  - 接受的 `version` 必須**等於現行版本加 1**（第一份為 1）。不用時間戳排序，也不接受跳號：被入侵的主控台簽了很大的版本號，也無法卡住之後的政策；緊急停用（空白允許清單）永遠只需要「現行版本加 1」；
  - `issuedAt` 只作稽核與顯示，不參與排序，但超過「伺服器時間 + 5 分鐘」的政策一律拒絕；
  - 被入侵的主控台能讓擁有者簽下不想要的政策，屬於第 2 節第 3 點的信任範圍。
- **規則**：
  - **沒有政策，或政策的 `mandateHash` 不是這份委託，一律拒絕簽發**；
  - 允許清單**空白表示「不允許」**，也就是緊急停用。
- **順序**：先登記委託，再簽政策，因為政策含 `mandateHash`。
- **Gateway 執行**：供應商允許清單、每小時簽發張數（整份委託與每個供應商各一個上限，R4-L-9：供應商可以拒絕會話來誘導代理重開憑證，每張憑證在 `settleDeadline` 前占用額度，每供應商的上限限制單一供應商能耗掉多少額度）。另外對「回報 0 的憑證占用額度的比例」告警（第 5.1 節的 `open` 中零回報部分占 `totalCap` 的比例超過設定值，暫定 50%，實測後調整）。
- **代理服務執行**：單次價格上限、exact 主機、每日次數、門檻條件。代理服務從 Gateway 讀取同一份政策，不自己保存另一份。

### 5.4 x402 與供應商

- **供應商宣告支援**（決定 5）：402 回應的 `extra` 加上 `delegatedSigners: true`。
  - 代理服務只對有宣告的供應商簽發委託憑證；
  - 被拒原因是 `invalid_user_signature` 或 `session_not_signed_by_payer` 時，不自動重開，改回報錯誤。
- **`/x402/verify`**：已附署的委託憑證要驗證委託與撤銷。回傳的 `payer` 定為 `auth.user`，另外加 `signer` 欄位。
- **供應商 SDK**：
  - `verifyPaymentPayload` 接受登記的委派簽名：還原出的簽名者不是 `auth.user` 時，只有 `expect.delegation = 'allow'` 才不判為 `invalid_user_signature`（預設 `reject`，供應商宣告 `delegatedSigners` 後才開），回傳 `{ payer: auth.user, signer, delegated }`；簽名者是否為登記的委派金鑰，由 `checkOnChain` 或 Gateway 的 `/x402/verify` 判斷（`sdk/common/credential.js:65` 目前要求簽名者等於 `auth.user`）；
  - 會話驗證依第 4.3 節：`verifySessionKey(ctx, envelope, expect)` 改成驗「簽名者」，以 `expect.signer`（憑證的簽名者）取代 `expect.payer`（`sdk/common/session.js:55`），回傳加上 `signer`；
  - `checkOnChain` 讀委託與撤銷，規則與合約完全一致（含第 4.2 節的原因碼分類）；
  - 剩餘額度只作輔助判斷，真正的保證是 Gateway 的附署。
- **代理 SDK（`Backend/sdk/agent/`，R4-M-3）**：`index.js:170`、`:209` 目前寫死「簽名者必須等於付款人」。改法：
  - 新增獨立的委派簽名者選項 `delegate: { signer, mandateHash }`。它**只**用在開新會話時的 `LockAuthorization` 與 `SessionKey`（`index.js:514-554`），為此新增 `_requireSessionSigner(what)`：有付款人的 `signer` 就用它，否則用 `delegate.signer`；`delegate.signer` 的地址必須不同於 payer；
  - `payExact`、補充餘額（Gasless `:354`、Zap `:427`）仍走付款人的 `_requireSigner`，所以沒有付款人的 `signer` 時仍然拋 `signer_required`；委派簽名者永遠不會被這些路徑取用；
  - 委派簽名者包一層，只接受兩種 typed data：`LockAuthorization`（`user` 必須等於 payer）與 `SessionKey`，其他一律拋錯；
  - `adoptSession`（`index.js:748-769`）與 `verifySessionKey` 改成驗簽名者：憑證的 `auth.user` 必須是這個代理的 payer，會話授權的簽名者必須等於憑證的簽名者，回傳 `payer`（= `auth.user`）與 `signer`。
- **其他驗證者也要更新**：`scripts/provider-verify.js`、`x402_scheme_settle402_batch.md`、規格 §18。要寫明這是破壞性變更，以及第三方實作者怎麼改。
- **證據包**：
  - **供應商側**的結算證據（`SettlementItem`、`provider-settle.js` 與供應商離線提交用的資料）**格式不變**：Gateway 停機時，供應商可以自行結算委託憑證（Vault 從鏈上狀態解析委託，不需要額外資料）；
  - **代理服務**的證據包（規格 §15.1 的 `settle402-agent-evidence-v1`）新增 **`settle402-agent-evidence-v2`**（R4-M-4）：保留 v1 的欄位，加上 `mandate`（`SpendingMandate` 欄位、`ownerSignature`、`delegateSignature`、登記的交易雜湊與區塊）與 `signer`（委派金鑰地址）。只有委託憑證使用 v2；擁有者本人簽的憑證與舊憑證維持 v1，歷史證據不動；
  - v2 的資料來源是 `SpendingMandate` 資料表（第 5.1 節）；
  - 實作時同步更新：共用向量（`Backend/sdk/common`）、前端雜湊 `frontend/libs/agent-evidence-hash.ts`、代理服務 `Backend/agent-service/src/payments/evidenceBundle.js`、規格 §15.1 的欄位表與信任前提（第 2 節第 10 點）、規劃（一）§6.5 的證據段落；AC-9 涵蓋 v2 的向量。

### 5.5 限流與代送

- `/auth/*` 的中介層「以 IP 為鍵、驗證後以簽名者限流」**已經實作**（規劃（一）G1：`Backend/src/api/routes/index.js:47` 的 `byIpAuth`，套用在 `:241`、`:253`，驗簽後 `issuanceService.js:167` 的 `assertVerified`；第四輪審查 R4-L-2），委託的簽發直接沿用，簽名者是委派金鑰（每份委託一個桶）。剩下的只有代理服務出口 IP 的配額：它從 loopback 呼叫 Gateway，所有租戶落在同一個 `ip:127.0.0.1` 桶；配額由設定指定，要記錄它和「無須許可」原則的關係（第 10 節第 6 點）。
- 代送 `registerMandate` 與 `revokeMandateFor`：比照 D23，設限流與每日預算。
- `GET /mandates?owner=` **公開**：資料本來就在鏈上事件裡，依 D18 不以簽名隱藏。

### 5.6 其他

- **`settlementPoster`**（R4-M-7）：委託憑證的預檢要自己歸類原因，不能再記為 0。
  - 現況：`precheck` 的模擬被拒時，只能把「餘額不足」以外的原因記為 0（`settlementPoster.js:355-361`），委託被拒也會是 0，之後一直重試到期限，D22 沖銷時原因不明；
  - 改法：對 `mandateHash` 不為空的憑證，模擬被拒時讀取 `delegateMandate`、`mandates`、`revokedAt`、`mandateSpent` 與區塊時間，依第 4.2 節的順序歸類出 11～16，記入 `lastRejectReason`；以共用的純函式實作，並用跨語言向量與合約對照；歸類不出原因時才記 0；
  - 永久（11、12、14、15、16）：告警（同一張憑證只告警一次），排除出批次，不重試；`expiryCron` 到期以 D22 沖銷並標明原因；
  - 暫時（13）：和 `INSUFFICIENT_BALANCE` 一樣保留、每輪重試，到 `settleDeadline` 為止，等級為 info。
- **供應商 SDK**（`sdk/provider/settle.js`）：`REJECT_REASONS`（:42-53）加入 11～16；最終狀態判斷 `FINAL_REASONS`（:62）加入永久原因的名稱，13 不加（可在期限內重送）。
- `exitChallenger`：支援委託憑證，並一併處理 `runOnce({ urgentOnly })`。
- 原因碼對照表（三份要同步）：`abis.js:23-34`、`sdk/provider/settle.js:42-53`、規格 §5；`settlementPoster.js:42` 的 `R` 常數。

---

## 6. 代理服務（在規劃（一）的基礎上）

1. **委派金鑰**：每份委託一把；登記時由它簽 `DelegateAcceptance`。
   - **保管方式（第四輪審查 R4-H-1 更正）**：規劃（一）的部署（決定 4）沒有 KMS 或 HSM，所以這裡沿用同一套信封加密：委派金鑰的私鑰以擁有者的資料金鑰加密後存進資料庫，主金鑰是本機檔案。金鑰**可以被行程讀出，也可以被主機上的入侵者取走**；原稿的「KMS、不能匯出」在目前的部署下做不到，不能當作安全前提。
   - 影響：委派金鑰的有效期是整份委託（最長 30 天），不像會話金鑰只有一張憑證的期間；洩漏後的損失上限是合約強制的 `totalCap`（第 2 節第 7 點）。
   - 日後若改用 KMS 或 HSM 再升級，並更新第 2 節第 7 點。
   - 金鑰與授權家族的對應、家族預算：不處理（決定 8，第 11.1 節 R4-H-2）。
2. **代簽與工廠分離（R4-M-3）**：依 Gateway 上的政策與門檻條件判斷；符合就以委派金鑰簽 `LockAuthorization` 與 `SessionKey`，否則改走每張憑證確認。
   - `Backend/agent-service/src/payments/agentFactory.js` 的既有工廠**不變**：建出的 Agent 沒有 `signer`，也沒有 `delegate`，規劃（一）AC-1 的前提（託管的 Agent 沒有 signer）繼續成立；
   - 另設**委託專用的工廠**（例如 `makeMandateAgent`）：只在政策通過、委託有效時才取得委派金鑰，建出帶 `delegate: { signer, mandateHash }`、但沒有付款人 `signer` 的 Agent（第 5.4 節）；其他工廠永遠拿不到委派金鑰；
   - 即使在委託專用的工廠建出的 Agent 上，`payExact` 與補充餘額仍拋 `signer_required`；
   - 把規劃（一）AC-1 的測試擴充成「委託模式以外的路徑拿不到任何簽名者」，並確認委託模式下 `payExact` 與補充餘額仍失敗（AC-16）。
3. **門檻與額度**：以最壞支出（圈存上限）計算，自主支出的累計與其他上限分開；簽新憑證前讀 Gateway 的剩餘額度（`totalCap − used − open`，第 5.1 節），不足就改走每張確認並提示。
4. **自動路徑**：
   - 「既有會話被拒時自動開新憑證」只在供應商宣告支援、而且被拒原因不是簽名不符時才允許；
   - exact 不支援委託；
   - 自動補充一律關閉。
5. **停用會話的訊號**：監看鏈上的 `MandateRevoked`、`ExitRequested`（`latest`），並在每次簽 Voucher 前檢查本機狀態。
6. **OAuth**：委託模式的權杖只發給預先核可的 redirect（claude.ai 的回呼、localhost），沿用規劃（一）的同意頁；不另外要求錢包簽同意（決定 9）。權杖帶模式範圍與支出上限。釣魚的殘餘風險見第 10 節第 7 點。
   【R4-H-2 不處理（決定 8）：目前沒有定義「哪個授權家族可以使用哪一份委託的委派金鑰」。委派金鑰是每份委託一把、不分家族；任何該擁有者的家族（包括被釣魚而核准的）都能觸發自主付款，Gateway 與合約看不到家族，只有代理服務能限制。建議見第 11.1 節與第 10 節第 7 點，列為揭露。】
7. **額度被耗盡的防護（R4-L-9）**：供應商可以拒絕會話來誘導代理重開憑證，每張憑證在 `settleDeadline` 前占用額度（回報 0 也是）。防護是 Gateway 政策的「每供應商每小時簽發上限」與「回報 0 的占用比例」告警（第 5.3 節）；代理服務在額度不足時不重開（第 3 點）。

---

## 7. 主控台

1. **只限外部錢包**：
   - 主控台依 Privy 的 `isEmbedded` 拒絕 Email 錢包簽委託與政策，並說明原因；
   - 這只對誠實的主控台有效，第 2 節第 3 點要揭露。
2. **委託**：
   - 設定單張上限、總額、期限、登記截止時間：
     - `validAfter` 預設為簽名時間（不限制過去，第 4.1 節）；`registerBy` 預設為簽名後 1 小時，可調整；期限預設 7 天以內（第 10 節第 1 點）；
     - **`totalCap` 的提示（R4-L-9）**：每張憑證在 `settleDeadline` 前占用額度，回報 0 也是，所以 `totalCap` 應不小於「5 小時內可能的最大支出」；畫面同時顯示目前的占用（`open`）與回報 0 的占用比例（第 5.1 節）；
   - **擁有者的 ETH（R4-M-9）**：建立委託時檢查擁有者錢包的 ETH 餘額，不足就警示（不阻擋），並說明原因：撤銷、Exit 與爭議都是擁有者自己送的交易；Gateway 代送在 Gateway 停機時不能用（第 5 點的退路需要 ETH 或第三方代送）；爭議另需錢包裡的 USDC 作保證金（第 10 節第 4 點）；
   - 代理服務產生新的委派金鑰並簽 `DelegateAcceptance`；
   - 擁有者簽 `SpendingMandate`，由 Gateway 代送登記，或自己送出。
3. **政策**：委託登記之後才簽 `AgentPolicy`，直接上傳到 Gateway，並讀回生效的雜湊。`version` 由主控台讀 Gateway 的現行版本加 1；允許清單與簽發張數在 typed data 內，錢包可顯示（第 5.3 節）；`policyHash` 涵蓋的其餘欄位只看得到雜湊，要在主控台明列並揭露（第 2 節第 3 點）。
4. **額度**：顯示 `totalCap − 鏈上已用 − 占用`。占用在 `settleDeadline` 前不會釋放，要說明這會讓閒置的額度暫時不能再簽發新的委託憑證。
   （第四輪審查 R4-L-3 更正：委託的占用只是額度的記帳，不鎖擁有者的資金，也不影響擁有者自己的出金。資金的鎖定是既有的圈存規則：每張憑證簽發時鎖定 `maxCap`，回報後釋放未用的部分，見 `issuanceService.js:250-259` 與規格 §3。）
5. **撤銷與停用**：
   - 緊急停用：簽下一版（現行版本加 1）的政策，把允許清單清空，不需要 gas；
   - 撤銷：簽 `RevokeMandate`，由 Gateway 代送或自己送出；尚未登記的委託也可以撤銷；
   - **不經 Gateway 的退路（R4-M-9）**：Gateway 與代理服務都停機時，擁有者仍可：
     - 以自己的錢包送 `revokeMandate`（需要 ETH）；
     - 用 `Backend/scripts/revoke-mandate.js` 送出 `revokeMandateFor`：輸入委託欄位與擁有者對 `RevokeMandate` 的簽名（可用任何錢包簽 typed data），任何人都能代送，不需要擁有者的 ETH；腳本只依賴 RPC 與 Vault 地址，不呼叫 Gateway 與代理服務；
     - 發起 Exit，並以 `releaseChallenges` 釋放已過期或超出撤銷界線的挑戰（任何人可呼叫，第 4.6 節）；
     - 以上三項由 AC-11 驗收。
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
- **還原備份（R4-M-6，低優先、實作時一併處理）**：還原舊的 PostgreSQL 備份後，已簽發的憑證（供應商手上有，可在最長 `expiresAt + 4 小時` 內結算）在表裡不存在，額度占用會低估。偵測到帳本回溯（鏈上 `mandateSpent` 大於鏡像、備份還原旗標）時，用既有的 `ReconciliationHold`（`guards.js:27-31`）暫停所有委託簽發，直到對帳完成且超過 `MAX_MACAROON_TTL + 4 小時`；寫進還原手冊（AC-13）。
- 主網的 UUPS 升級不在本次範圍（D17、D21）。

---

## 9. 驗收

| 編號 | 標準 |
|---|---|
| AC-1 | 鏈上：任何 calldata 都不超過 `totalCap`；失敗的項目不累計額度；搶先登記失敗；已撤銷或過了 `registerBy` 的委託不能登記；已登記的委託重送回傳成功（含已撤銷者）；pause 期間不能登記，撤銷與結算照常；`mandates[h]` 不超過 3 個 slot |
| AC-2 | 撤銷：超出界線的憑證，結算被拒；撤銷交易上鏈後，Gateway 立即拒絕附署；相關會話停止 |
| AC-3 | Exit：委派挑戰與本人簽的一樣保留全額 `maxCap`，不受 `totalCap` 限制（2026-12-03 審計 20261203 第 2、3 項取代原「保留額加總不超過 `totalCap`」）；撤銷且超出撤銷界線、或額度已用完的單筆略過、不 revert、不標記為已挑戰（之後仍可用本人簽名挑戰）；只有撤銷且超出界線者可提早釋放，額度用完不提早釋放 |
| AC-4 | 額度占用：並行簽發不超過總額（`used + open + maxCap ≤ totalCap`）；Indexer 處理兩個事件之間沒有空窗（`DelegatedSettlementApplied` 先於 `SettlementItemApplied`）；回報 0 與雙簽都不會讓其他已附署的憑證被拒 |
| AC-5 | 政策：沒有政策就拒絕；被入侵的代理服務無法讓 Gateway 繼續使用舊政策；清空允許清單後立即停止簽發 |
| AC-6 | 會話：委派金鑰不能替擁有者本人簽的憑證簽 `SessionKey` |
| AC-7 | 相容：未宣告支援的供應商不會收到委託憑證；被拒時不自動重開；原因碼 11～16 在 `abis.js`、供應商 SDK、規格 §5 三份表一致，13 可重送、其餘永久，`settlementPoster` 的預檢不再把委託被拒記為 0 |
| AC-8 | Gateway 停機時，供應商能以既有格式的結算證據（供應商側的 `SettlementItem` 與離線提交資料）自行結算委託憑證 |
| AC-9 | Solidity、後端、SDK、前端的向量一致，包含新型別、`AgentPolicy` 與證據包 v2 |
| AC-10 | t08 攻擊清單，每一項都要失敗：<br>• 只用委派金鑰付給清單外的供應商<br>• 撤銷後簽發<br>• 搶先登記<br>• 登記擁有者已撤銷的委託<br>• 重送失敗項目燒掉額度<br>• Exit 時灌入大量挑戰<br>• 雙簽吃掉其他供應商的額度<br>• 代理服務扣住新政策<br>• 簽很大的 `version` 或未來的 `issuedAt` 來卡住緊急停用<br>• Email 錢包簽委託 |
| AC-11 | 擁有者側的退路（R4-M-9）：Gateway 與代理服務都停機時，擁有者能以自己的交易撤銷委託、發起 Exit，並釋放已過期或超出撤銷界線的挑戰；撤銷也能由任何第三方憑擁有者的簽名，用 `revoke-mandate.js` 代送 `revokeMandateFor`；主控台在建立委託時檢查擁有者的 ETH 並說明用途 |
| AC-12 | 家族邊界（R4-H-2，**不處理，決定 8**，保留編號）：A 家族核准的委託額度不能被 B 家族使用；撤銷 A 家族後它的自主支出立即停止；家族預算由代理服務強制 |
| AC-13 | 帳本還原（R4-M-6，**低優先，實作時一併處理**）：還原舊的 PostgreSQL 備份後，委託簽發保持暫停，直到鏈上已用額度對帳完成且未知憑證的結算期限已過 |
| AC-14 | 已用額度與占用（R4-M-2）：Gateway 沒有對應憑證的鏈上委託結算也計入 `used`（`spentAfter` 鏡像）；回報 0 的憑證在 `settleDeadline`（以 finality 區塊時間判斷且鏈上查無紀錄）之前計 `maxCap`，之後釋放；對帳使用 `appliedBlock`；鏈上讀值大於鏡像時以較大者為準、暫停該委託並告警；簽發與 Indexer 並行時沒有死結（全域鎖順序，第 5.2 節） |
| AC-15 | 政策（R4-M-5）：`version` 不等於現行版本加 1 的政策被拒；`issuedAt` 超過伺服器時間加容許誤差的政策被拒；允許清單與簽發張數在錢包的 typed data 可見；沒有 `agentId` |
| AC-16 | 代理服務在委託模式以外的路徑，仍然拿不到任何簽名者（規劃（一）AC-1 的回歸測試）；委託模式下 `payExact` 與補充餘額仍拋 `signer_required`（R4-M-3） |

---

## 10. 待決事項

以下七項已於 2026-12-03 依第四輪審查的建議定案（第 1 節決定 9）。「還需要的證據」改為實作時要補的實測；第 1、2 點的數值是暫定值，實測結果明顯不符時再提出修改。

1. `REVOKE_GRACE`、`MAX_MANDATE_DURATION` 的數值，要依 Indexer 延遲的實測與 Exit 可用性確定。（`MAX_CLOCK_SKEW` 已由 R4-L-1 處理：常數刪除，第 4.1 節。）

   **已定案（決定 9）**：合約常數維持 `REVOKE_GRACE` 10 分鐘、`MAX_MANDATE_DURATION` 30 天（`MAX_CLOCK_SKEW` 已刪除，見 R4-L-1）；主控台的**預設**期限用 7 天以內、`totalCap` 預設小額（第 2 節第 7 點：單機入侵時合約上限是唯一保證）。
   - `REVOKE_GRACE` 只需涵蓋「Gateway 讀 `latest` 到簽發交易提交」的時間（`TX_OPTS` 的逾時與等候最多約 20 秒，`issuanceService.js:28`）、RPC 的落後與 Gateway 時鐘對區塊時間的誤差；10 分鐘有很大餘裕。取太小的代價不對稱（誠實簽發的憑證結算失敗，供應商依 D22 承擔），取太大只是把已經有 4 小時的窗口多加幾分鐘，所以不縮。
   - `MAX_MANDATE_DURATION` 的 Exit 意義見 R4-M-1：入侵者可以簽出到期日很遠的憑證來挑戰，凍結的上限是整筆 Exit 金額（2026-12-03 審計 20261203 第 2、3 項後不再受 `totalCap` 限制）；擁有者撤銷後超出界線的挑戰即可釋放，所以凍結不會長達 30 天，前提是擁有者能在 Gateway 停機時撤銷（AC-11）。
   - **還需要的證據**：（a）Base Sepolia 上 `latest` 對 Gateway 時鐘的落後（連續 24 小時，取 p99）；（b）`issue()` 在負載下的 p99；（c）Indexer `safe` 落後（D20）的分布，用來決定「已用額度同步」與預留釋放的延遲；（d）Windows 主機與區塊時間的時鐘漂移。
2. **委託憑證要不要使用比 3600 秒更短的最長 TTL**：可以縮小撤銷空窗，代價是憑證效期變短。

   **已定案（決定 9）**：不改合約，也不在 `SpendingMandate` 加 TTL 欄位。Gateway 對委託憑證的預設 TTL 用現有預設值 600 秒、上限 900 秒（`config.js:194-197`；規劃（一）的 1200 秒是為了人工簽名的延遲，自主路徑不需要）。
   - 理由：鏈上窗口是 `revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE + 4 小時`，其中 4 小時（`SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`）佔絕大部分；即使在委託中加 `maxTtl = 600`，窗口也只從約 5 小時 10 分縮成約 4 小時 20 分，而且入侵者可以回填 `expiresAt`，所以縮短簽發時的 TTL 對雙重入侵幾乎沒有效果。Gateway 端的較短 TTL 只降低誠實流程裡「簽了沒用到」的圈存與預留占用。
   - **還需要的證據**：供應商典型會話長度與 SDK 的 60 秒提前關閉加 90 秒餘裕（規劃（一）§3.4）在 600 秒下剩下的可用時間（約 450 秒）是否夠用。
3. **鏈上供應商清單**：要不要在委託中加 Merkle root，讓「Gateway 與代理服務同時被入侵」時仍有限制。

   **已定案（決定 9）**：本階段不做 Merkle root，**也不加 `provider` 欄位**（使用者已接受單機部署的信任範圍，決定 8；Vault 只剩約 2 KB，第 4.7 節）。以下保留原分析，作為日後要加鏈上限制時的首選：在 `SpendingMandate` 加一個可選的 `provider` 欄位（`address(0)` 表示由 Gateway 的政策決定，非零表示只能付給這一個供應商）。
   - 理由：Merkle root 要在每筆結算帶證明（`SettlementItem` 格式與供應商的離線證據格式都要改，違反 AC-8「格式不變」與規格 §15 的相容原則）、每筆多約 `32 × log2(n)` 位元組的 calldata 與雜湊 gas，而且證明要隨證據保存；單一供應商欄位只多一次比較，不改 `SettlementItem`。
   - 在目前的單機部署下（第 2 節第 7 點），單一供應商委託是唯一能在主機被入侵時**由合約限制付款對象**的做法，涵蓋最常見的「代理固定呼叫某個 API」。代價：一個供應商一份委託與一把委派金鑰；任意清單的鏈上限制仍沒有。
   - **還需要的證據**：使用者是否接受「多供應商只能靠 Gateway 政策」；加一個欄位對 `_trySettle` 的 gas 與 stack 的影響。編譯原型（第 4.7 節）顯示 Vault 只剩約 2 KB 餘裕，加欄位前要先量大小。
4. **代送爭議（`disputeFor`）**：要不要用合約變更支援，讓沒有 ETH 的擁有者也能發起爭議。

   **已定案（決定 9）**：本階段不做；維持決定 7 的揭露，並把前置檢查做在介面。
   - 理由：爭議保證金從擁有者**錢包**的 USDC 轉入（`Dispute.sol:165-166`、`Vault.reserveDisputeBond`），刻意不動 Vault 餘額（`Vault.sol:405-409`，避免抽走已圈存的擔保）。代送者不能花擁有者錢包的 USDC，除非另外簽 EIP-3009 授權給 Vault；那是新的簽名型別、新的合約入口與新的防重放規則，工作量與風險遠大於「擁有者備一點 ETH」。爭議窗口是 72 小時，擁有者有時間補 ETH。
   - 介面做法：建立委託時檢查擁有者的 ETH 與錢包 USDC，不足就警示（「發起爭議需要 ETH 與保證金」）；爭議頁沿用規劃（一）§6.5 的預檢。
   - **還需要的證據**：Base Sepolia 上 `approve` 加 `openDispute` 的實際 gas；若未來上主網，再依 gas 成本重議。
5. **仲裁原則**：委託有效時，「代理未經授權」不構成退款理由；但撤銷後、仍在寬限內簽發的憑證，算不算「委託有效」，要明確規定。

   **已定案（決定 9）**：以**可由鏈上驗證的事實**為準：一張憑證只要通過了 Vault 的委託檢查並完成結算，就視為擁有者授權（包括撤銷後落在 `REVOKE_GRACE` 與界線內的憑證）。仲裁者不判斷「代理是否被授權」，只判斷服務有沒有交付與金額是否合理（受規格 §6 的證據限制）。
   - 理由：合約看不到簽發時間，Gateway 的簽發紀錄只是營運方的單方說法，不能作為仲裁的客觀依據；若規定「撤銷後簽發的算未授權」，仲裁者只能相信 Gateway 或擁有者其中一方。撤銷後的窗口風險已在第 2 節第 4 點揭露，並以 `totalCap` 為上限。
   - 寫進規格 §6：仲裁指引新增一句，不改 `Dispute.sol`。
   - **還需要的證據**：不需要實測；需要使用者確認這個責任劃分，並讓主控台撤銷畫面清楚告知「撤銷前已簽發、仍在期限內的憑證仍會結算」。
6. **代理服務出口 IP 的限流配額**，以及它和「無須許可」原則的關係。

   **已定案（決定 9）**：不給任何外部來源特權。只對「來源是 loopback」的請求設定獨立的配額倍數（設定值，例如 `AGENT_LOOPBACK_IP_FACTOR`），其餘來源（Cloudflare Tunnel 轉進來的真實用戶端 IP）不變。
   - 理由：`TRUST_PROXY=loopback` 時，外部請求的 `req.ip` 是真實用戶端 IP（規劃（一）§10 實測），只有同一台主機上的行程才會是 127.0.0.1，所以這個倍數不會讓外部有特權，與「無須許可」不衝突。真正限制濫用的是驗簽後的簽名者桶（每份委託一個委派金鑰）與 Gateway 政策的每小時張數，不是 IP 桶。若日後代理服務搬到別台主機，要改用服務之間的認證，不能改成信任某個來源 IP。
   - **還需要的證據**：代理服務在租戶數與自主呼叫頻率下，`prepare`／簽發的實際請求率，對照 `IP_FACTOR` 的桶大小（`redis` 的 `rateLimiter`）。
7. **Claude 的自訂 connector**：委託模式要求預先核可的 redirect，和 Claude 的 connector 實際使用的 redirect 是否相容。

   **已定案（決定 9）**：相容性不是問題；委託模式沿用規劃（一）的同意頁（顯示新客戶端、註冊時間、redirect 類型），**不另外要求錢包簽同意，也不綁家族預算**（決定 8）。以下保留原分析作為揭露：預先核可的 redirect **不足以防釣魚**，委託模式要「預先核可的 redirect」**且**「擁有者以錢包簽同意」，並且把預算綁到家族（R4-H-2）。
   - 相容性：規劃（一）§10 的 A0 實測已確認 claude.ai、Desktop、mobile 一律用 `https://claude.ai/api/mcp/auth_callback`，Claude Code 用 loopback；兩者都在預先核可清單內。
   - 不足以防釣魚：claude.ai 的 redirect 對所有使用者都相同。攻擊者用自己的 Claude 帳號新增 connector，把產生的授權連結傳給擁有者；擁有者登入主控台並同意後，授權碼被送回 claude.ai，由攻擊者的 Claude 工作階段換成權杖。redirect 檢查擋不住這件事。本機 loopback 的 redirect 也一樣：同一台電腦上的任何行程都能開一個 loopback 埠。
   - 所以同意頁要：（a）顯示這是「新的客戶端、註冊時間、redirect 類型」，客戶端名稱不可信（規劃（一）§6.2）；（b）要求擁有者以錢包簽一份同意（包含 `mandateHash`、家族預算上限、期限），Email 錢包不能簽（與第 7 節第 1 點一致）；（c）代理服務以這份簽名建立「家族—委託」授權，沒有就只能用規劃（一）的每張確認。
   - **還需要的證據**：在 claude.ai、Desktop、Claude Code 實測授權頁多一個簽名步驟的可行性與逾時（授權端點 10 秒的限制針對 discovery、registration、token 端點，授權頁在主控台，不受影響，但要實測 redirect 回送前的等待）。

---

## 11. 審查處理（第三版的兩份審查中，與委託有關的項目）

| 來源 | 問題 | 處理 |
|---|---|---|
| 合約 H-1 | 已用額度在其他檢查之前寫入，失敗也不回滾 | 第 4.2 節第 4 點：在入帳處才寫入；AC-1 |
| 合約 M-1 | 搶先登記委派地址 | 第 4.1 節：`DelegateAcceptance`、`delegate ≠ owner` |
| 合約 M-2 | 簽了未登記的委託無法撤銷，營運方可以挑選要登記哪一份 | 第 4.4 節：撤銷尚未登記的委託；`registerBy`；每次換新金鑰 |
| 合約 M-3 | 委派金鑰可以替擁有者的憑證簽 `SessionKey` | 第 4.3 節 |
| 合約 M-4 | 額度部分用掉時，Exit 保留過多 | 第 4.6 節：揭露（決定 6；2026-12-03 起保留全額 `maxCap`，仍揭露） |
| 合約 M-5 | 挑戰額度的累計方式沒寫清楚 | 第 4.6 節：原為同一次 Exit、同一份委託的保留額加總不超過 `totalCap`（R4-M-1 修訂）；**已取代**：2026-12-03 審計 20261203 第 2、3 項改為全額保留，沒有逐份委託的額度記帳 |
| 合約 M-6 | 回報 0 的憑證讓預留失準 | 第 5.1 節：預留保持到 `settleDeadline` |
| 合約 M-7 | 委託沒有絕對時間上限 | 第 4.1 節（時間） |
| 合約 L-1 | 原因碼語意改變 | 第 4.2 節：查不到委託時維持 5 號 |
| 合約 L-2、接縫 高-3 | 兩個事件分開提交，造成預留空窗 | 第 5.1 節：已用額度取 `spentAfter`、額度占用從憑證表計算；第 4.2 節：`DelegatedSettlementApplied` 先於 `SettlementItemApplied`（第四輪審查 R4-M-2 修訂） |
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

### 11.1 第四輪審查（2026-12-03）

範圍：設計文件對照**目前的程式**（`FP` 分支 `4031117`），包含規劃（一）已實作的 `Backend/agent-service/`、`Backend/sdk/agent/`、`frontend/libs/agent-*.ts`；合約只讀 `foundry/src/` 的 Vault、ExitManager、Dispute、X402Types；Gateway 只讀簽發、守衛、Indexer 處理器、結算 worker 與到期排程。前三輪已處理的項目（第 11 節表）不重提。審查只讀不改程式，沒有編譯合約、沒有跑測試、沒有實測鏈上數據。

嚴重度：H 會破壞本規劃的核心保證或信任主張；M 會讓實作出錯、資金記帳不一致或讓某一方失去退路；L 是文字、數值或小的一致性問題。**「已改文」表示對應章節已直接修改；2026-12-03 使用者指示修正功能性問題後，原本標示「建議（待決）」的功能性項目已採納為本文各節的設計（表內「建議處理」欄改指向章節）；R4-H-1、R4-H-2 依決定 8 不處理。**

#### 發現

| 編號 | 問題 | 建議處理 | 影響的章節 |
|---|---|---|---|
| R4-H-1 | **兩道防線在目前部署下不獨立，且金鑰保管的前提做不到。**<br>• 規劃（一）決定 4 把代理服務、Gateway、PostgreSQL 放同一台主機；Gateway 附署金鑰來自本機設定（`Backend/src/signer/index.js:33-35`），代理服務資料金鑰以本機檔案的主金鑰包裝（`agent-service/src/crypto/envelope.js:50`（`server.js:124` 啟動時載入）），沒有 KMS。<br>• 原第 6 節第 1 點「放在 KMS、不能匯出」在這個部署下不成立；主機被入侵 = 附署金鑰加委派金鑰一起外洩，允許清單與政策失效，只剩合約的 `totalCap`。<br>• 委派金鑰的有效期是整份委託（最長 30 天），比會話金鑰長得多。 | 已改文：第 2 節第 7 點、第 6 節第 1 點如實寫出保管方式與單機入侵情境。<br>建議（待決）：預設值保守（期限 7 天內、`totalCap` 小額），主控台揭露照第 2 節第 7 點；第 10 節第 3 點的單一供應商欄位是單機入侵時唯一能由合約限制付款對象的做法。<br>**不處理（決定 8）**：維持第 2 節的揭露。 | §0 第 4 點、§2、§6.1、§7.6、§10.3 |
| R4-H-2 | **委託與 OAuth 授權家族沒有綁定。**<br>• 規劃（一）的邊界是「家族」（`sessionStore.js:34,66` 以 `familyId` 為鍵；`oauth/provider.js` 撤銷以家族為單位），AC-2 保證權杖只能用自己核准的憑證。<br>• 委託模式的委派金鑰是每份委託一把、不分家族：該擁有者的任何家族（含被釣魚核准的客戶端）都能觸發自主簽發，額度共用。Gateway 與合約看不到家族，只有代理服務能限制。<br>• 預先核可的 redirect 擋不住釣魚（第 10 節第 7 點）。 | 建議（待決）：<br>• 委託模式下，每個家族要有擁有者錢包簽的同意（含 `mandateHash`、家族預算上限、期限），才能使用該委託的委派金鑰；<br>• 代理服務以家族累計自主支出並強制家族預算（Gateway 只強制委託層級的總額與允許清單，要寫明）；<br>• 撤銷家族 = 立刻停止該家族的自主簽發與其會話，不銷毀委派金鑰（其他家族還在用）；撤銷委託 = 全部停止；<br>• 預設一份委託綁一個家族。<br>新增 AC-12。<br>**不處理（決定 8）**：維持第 2 節的揭露。 | §6.6、§7、§9、規劃（一）AC-2 |
| R4-M-1 | **Exit 挑戰額度的算法無法照原文實作。**<br>• 原文「已結算或已釋放的挑戰不計入」：`_release` 只在有人呼叫時才移除（`ExitManager.sol:167-169,282`），已結算但未釋放的挑戰仍在保留額內，同時又已進入 `mandateSpent`，重複計算會讓合法的後續挑戰被略過；要排除就得迴圈，違反 `challenge` 的有界 gas。<br>• 入侵者（附署金鑰加委派金鑰）可簽出到期日很遠的憑證來挑戰，凍結擁有者的 Exit 到 `totalCap` 為止；「釋放條件」要有撤銷後的出口才不會卡 30 天。<br>• 已撤銷且超出界線的憑證，不應該被接受為挑戰。<br>• 「額度用完」要精確定義：憑證的實際金額可能小於 `maxCap`，只有 `totalCap − mandateSpent == 0` 才能確定無法結算。 | 已改文（2026-12-03）：§4.6（額度改為同一次 Exit、同一份委託的保留額加總 ≤ `totalCap`，`_outstandingByMandate`；撤銷後略過與釋放條件；揭露凍結上限）、§9 AC-3；規格 §3 於實作時更新。**其後已被取代**：2026-12-03 審計 20261203 第 2、3 項取消 `_outstandingByMandate` 與「額度用完即釋放」，改為全額保留（§4.6 現行規則）；上面關於額度算法的批評仍是改版的背景。 | §4.6、§9 AC-3、規格 §3 |
| R4-M-2 | **預留與已用額度的資料來源會漏算，且回報 0 的憑證沒有結案機制。**<br>• Indexer 的 `SettlementItemApplied` 有「鏈下沒有對應憑證」的分支（`handlers.js:323-329`；2026-12-03 改文時核對，原稿寫 318-325 偏移）與 EXPIRED/VOID 仍上鏈的分支（`handlers.js:393-406`）；原文依 `MacaroonTicket.mandateHash` 累加，這兩種都不會計入，鏈下鏡像會低於鏈上，Gateway 之後會超額簽發，由供應商承擔（D22）。<br>• 「預留從憑證表計算」與「已用額度累加」是兩份衍生資料，沒有說明誰是準。<br>• 回報 0 的憑證是 `SETTLED`、`onChainStatus = NONE`（`settlementService.js:177`），`expiryCron` 只處理 LOCKED 與未上鏈的 SETTLED（`expiryCron.js:138-157`），不會結案；預留釋放要自己用 `settleDeadline` 與 finality 區塊時間判斷。<br>• 對帳寫「同一個 `scannedBlock`」，應該是 `appliedBlock`（沒有死信的最高區塊，`status.js`），否則有缺口時會誤判已同步。 | 已改文（2026-12-03）：§4.2（`spentAfter` 事件與發出順序）、§5.1（`used`／`open`、釋放時間、零回報的新路徑、對帳改用 `appliedBlock`）、§5.2 第 3 點（全域鎖順序與 Indexer 路徑）、§9 AC-4、AC-14。 | §5.1、§5.2 第 3 與 5 點、AC-4 |
| R4-M-3 | **SDK 寫死「簽名者 = 付款人」，規劃（一）AC-1 的前提也會被打破，兩者都沒寫進本規劃。**<br>• `sdk/agent/index.js:170,209` 拒絕 signer 與 payer 不同；`sdk/common/credential.js:65` 與 `session.js:55`（`verifySessionKey` 的 `expect.payer`）都要求簽名者等於擁有者。<br>• 規劃（一）AC-1「沒有擁有者簽名，任何路徑都開不出憑證」靠「託管的 Agent 沒有 signer」（`agentFactory.js`、`service.js` 檔頭）；委託模式需要 signer，若用同一個工廠加上委派 signer，`payExact`、補充餘額等路徑都會拿到它。 | 已改文（2026-12-03）：§5.4（`delegate` 選項、`adoptSession`／`verifySessionKey` 驗簽名者）、§6 第 2 點（委託專用工廠）、§9 AC-9、AC-16；規劃（一）§6.4 與 AC-1 的測試於實作時擴充。 | §5.4、§6、規劃（一）§6.4、AC-9、AC-16 |
| R4-M-4 | **證據包 v1 無法證明委派簽名有效。**<br>• 規格 §15.1 的十六個欄位沒有委託；`credential` 是委派金鑰簽的、`sessionKeyGrant` 也是委派簽的，第三方無從驗證它代表擁有者。<br>• 規格 §15.1「信任前提」寫的是擁有者簽 `sessionKeyGrant`，委託模式下不再成立：擁有者沒有逐張簽名，爭議的主要證據是供應商的 Receipt 加上委託與登記。<br>• 原第 5.4 節「證據包格式不變」只適用於**供應商側**的結算證據；代理服務的證據包（`evidenceBundle.js`、`frontend/libs/agent-evidence-hash.ts`、共用向量）需要新版本。 | 已改文（2026-12-03）：§2 第 10 點、§5.4（證據包 v2）、§9 AC-9；規格 §15.1、規劃（一）§6.5、前端雜湊與 `evidenceBundle.js` 於實作時更新。 | §5.4、規格 §15.1、規劃（一）§6.5、AC-9 |
| R4-M-5 | **政策的版本與簽名內容有三個問題。**<br>• `issuedAt` 只要求「比現行版本新」；擁有者（或被入侵的主控台）簽了未來的時間，之後所有政策（包含緊急停用的「空白允許清單」）都會因為「不夠新」被拒，直到那個時間。<br>• 簽的是 `policyHash`（bytes32），錢包只顯示雜湊，等於盲簽；「讀回確認」由主控台顯示，被入侵的主控台可以顯示假的內容。<br>• `agentId` 沒有定義；Gateway 看不到代理，只看得到委派金鑰。 | 已改文（2026-12-03，功能面）：§5.3（`version` 必須等於現行版本加 1、`issuedAt` 上限、允許清單與張數放進 typed data、移除 `agentId`）、§7.3、§9 AC-5、AC-10、AC-15；`policyHash` 涵蓋的其餘欄位的盲簽優先度低，沿用 §2 第 3 點。 | §5.3、§7.3、AC-5、AC-15 |
| R4-M-6 | **PostgreSQL 還原或遺失後會過度簽發。**<br>• 預留從憑證表計算（第 5.1 節）；還原舊備份後，已簽發的憑證（供應商手上有，可在最長 `expiresAt + 4 小時` 內結算）在表裡不存在，預留低估，Gateway 會多簽。合約仍保證不超過 `totalCap`，但多出來的由供應商承擔。<br>• 目前部署是單機加本機備份，這個情況不罕見。 | 已改文（2026-12-03）：低優先、實作時一併處理，使用既有的 `ReconciliationHold`（§5.1、§8）；AC-13。 | §5.1 對帳、§8、AC-13 |
| R4-M-7 | **新原因碼的分類與供應商側的揭露不完整。**<br>• 只寫「R_MANDATE_* 不重試」；但「尚未生效」是暫時性的（時鐘或區塊時間誤差），其餘才是永久的。<br>• `settlementPoster.precheck` 的模擬被拒時，只能把「餘額不足」以外的原因記為 0（`settlementPoster.js:355-361`），委託被拒也會是 0：會重試到期限，D22 沖銷時原因不明。<br>• 原因碼表有三份：`abis.js:23-34`、`sdk/provider/settle.js:42-53`、規格 §5（原文指的 `settlementPoster.js:42` 只有四個常數）。<br>• 第 2 節沒有供應商的風險揭露（AGENTS.md 要求同時考慮雙方權益）。 | 已改文（2026-12-03）：§4.2（原因碼表與永久／暫時分類，另增 16）、§5.6（`settlementPoster` 預檢歸類；三份原因碼表同步）、§9 AC-7；§2 第 8 點先前已改。 | §2、§4.2、§5.6、規格 §5 |
| R4-M-8 | **合約實作的可行性與介面細節。**<br>• `foundry.toml` 沒有 `via_ir`，`optimizer_runs = 200`；`_trySettle` 已有 10 個以上區域變數，加委託分支有 stack too deep 的風險。<br>• `registerMandate` 在 `pause()` 時的行為沒寫；新增支出授權不是資金出入，但 `pause` 是事件應變的工具。<br>• 每筆委託結算多約 4 次冷讀（委託兩個 slot、`mandateSpent`、`revokedAt`）、一次寫入與一個事件，影響 D19 的批次大小。<br>• `SpendingMandate` 的欄位一旦上主網（UUPS，D21）就不能改，新欄位要用新型別與新 mapping；struct 打包沒有規定。<br>• 登記檢查順序：已登記者必須在「已撤銷」之前判斷，冪等才成立。 | 已改文（2026-12-03）：§4.1（`whenNotPaused`、檢查順序、儲存打包、型別版本化）、§4.7（編譯原型已完成：Vault 沒有 stack too deep，ExitManager 拆出 `_challengeOne` 後可編譯，不需要 `via_ir`；Vault 22,486 bytes；委派結算每筆多 6.4k～35.2k gas）；原型另促成 §4.1 改成 2 個 slot、§4.6 改用單一 view 與少保留的處理。 | §4.1、§4.7、§10.1 |
| R4-M-9 | **擁有者側的退路沒有驗收項目。**<br>• AC-8 只涵蓋供應商自行結算；擁有者在 Gateway 與代理服務停機時，要能撤銷委託、發起 Exit、釋放挑戰，原文第 7 節第 5 點寫「由 Gateway 代送或自己送出」，沒有驗收「Gateway 不在」的情況，也沒提擁有者要有 ETH。 | 已改文（2026-12-03）：§7.2（ETH 檢查）、§7.5（不經 Gateway 的退路與 `revoke-mandate.js`）、§9 AC-11。 | §7.5、§9 |
| R4-L-1 | `validAfter ≥ block.timestamp − MAX_CLOCK_SKEW` 限制的是過去，原文說明卻寫「不能設在遙遠的未來」（未來由 `expiresAt ≤ now + 30 天` 間接限制）；`validAfter` = 簽名當下時，實際登記窗口只有 5 分鐘，`registerBy` 沒有作用。 | 已改文（2026-12-03）：採納「`validAfter` 不限制過去，由 `registerBy` 與 `expiresAt ≤ now + MAX_MANDATE_DURATION` 限制」；§4.1、§4.5（刪除 `MAX_CLOCK_SKEW`）、§7.2、§10 第 1 點。 | §4.1、§7.2 |
| R4-L-2 | 第 5.5 節說要把 `/auth/*` 改成以 IP 為鍵，但這是規劃（一）G1，**已實作**（`routes/index.js:47` 的 `byIpAuth`、`:241`、`:253`；`issuanceService.js:167` 驗簽後以簽名者限流）。 | 已改文：第 5.5 節。 | §5.5 |
| R4-L-3 | 第 7 節第 4 點說預留會影響擁有者自己的出金；實際上委託的預留只是額度記帳，不鎖資金（鎖定是既有圈存：簽發時鎖 `maxCap`，`issuanceService.js:250-259`）。 | 已改文：第 7 節第 4 點。 | §7.4 |
| R4-L-4 | 行號與引用：`Vault.sol:348` 是手續費計算，扣款在 345-351；`settlementPoster.js:42` 只有四個常數。 | 已改文：第 4.2 節第 4 點；原因碼表見 R4-M-7。 | §4.2、§5.6 |
| R4-L-5 | `exact` 與委託的關係沒寫（D23）：委派金鑰簽不出擁有者的 EIP-3009，`totalCap` 也不限制 `exact`。 | 已改文：第 2 節第 9 點。 | §2、§6.4 |
| R4-L-6 | 第 5.2 節的鎖順序「帳戶列 → 委託列 → 供應商 advisory lock」沒包含 Indexer：`handlers.js:297-305` 先鎖憑證列，再動帳戶列。 | 已改文（2026-12-03）：§5.2 第 3 點（全域鎖順序：憑證列 → 帳戶列 → 委託列 → advisory lock；Indexer 路徑的安排）。 | §5.2 |
| R4-L-7 | 第 2 節第 4 點只寫撤銷後的窗口；委託**自然到期**後有同樣的窗口（到 `m.expiresAt + 5 小時`）。 | 已改文：第 2 節第 4 點。 | §2 |
| R4-L-8 | Indexer 與 `GET /mandates` 要記錄「尚未登記就被撤銷」的雜湊（只有 `MandateRevoked`，沒有 `MandateRegistered`）；規格 D14 的「原使用者授權」要補一句：已登記的委託加委派簽名視為擁有者授權。 | 已改文（2026-12-03）：§4.4、§5.1（記錄尚未登記就被撤銷的雜湊）；規格 D14 的「已登記的委託加委派簽名視為擁有者授權」於實作時寫入規格 §3 與 §5。 | §5.1、規格 |
| R4-L-9 | 供應商可以用拒絕會話誘導代理重開憑證，每張憑證在 `settleDeadline` 前占用額度（回報 0 的預留也是），耗盡額度造成停擺；每小時簽發張數上限只是部分緩解。 | 已改文（2026-12-03）：§5.3（每供應商每小時上限、零回報占用比例告警）、§6 第 7 點、§7.2（`totalCap` 提示）。 | §5.3、§6 |

統計：H 2、M 9、L 9，共 20 項。

**使用者決定（2026-12-03，第 1 節決定 8）**：R4-H-1、R4-H-2 不處理，維持第 2 節的揭露；R4-M-5 的盲簽與 R4-M-6 的還原備份屬於營運與信任範圍，優先度低（實作時一併處理）。其餘 M、L 項目是功能正確性問題，同日已依使用者指示改入本文各節；實作前仍待定的只有第 10 節第 1、2 點的實測數值、第 3～7 點的使用者決定，以及第 4.7 節的編譯原型結果。

#### 審查中確認為正確的部分（對照程式，不需要修改）

- **Vault**：餘額檢查在寫入之前（`Vault.sol:345`），失敗的項目不寫任何狀態，所以「失敗不累計額度、`R_INSUFFICIENT_BALANCE` 重送不重複累計」可以做到；`delegate ≠ 0` 的檢查保證 `_recover` 失敗回傳的 `address(0)` 不會命中 `delegateMandate`。Vault 目前 17,910 bytes，與文中一致。
- **D10、D13、D14、D16**：委託不需要任何 Vault 角色；`SettlementRecord` 不變；階段二自行送出仍要使用者簽名（此時是委派簽名）、圈存附署與供應商簽名；撤銷與結算不受 `pause()` 影響。
- **爭議**：`openDispute` 要求 `msg.sender == rec.user`（`Dispute.sol:129`），`rec.user` 是擁有者，所以擁有者可以對委派結算開爭議，退款回到擁有者；雙簽補償也是。
- **Exit**：`_validateChallenge` 以 `ECDSA.recover(digest, userSig) != account` 拒絕非本人簽名（`ExitManager.sol:369`），委託分支確實要改；`releaseChallenges` 任何人可呼叫（無許可）。
- **規劃（一）的假設**：請求專屬槽位 `${familyId}#req:${requestId}`（`sessionStore.js:34`）、`promoteSession`（`sdk/agent/index.js:644`）、家族撤銷（`oauth/provider.js`）、`/auth/*` 限流（G1）、`latest` 讀取的逾時設定（`config.js:180`）都與文件一致。
- **撤銷界線的算術**：`expiresAt + 2 小時 + 2 小時 ≤ revokedAt + 1 小時 + REVOKE_GRACE + 4 小時`，即 `revokedAt + 5 小時 + REVOKE_GRACE`，與第 2 節第 4 點相符。
- **`exact`**：委派金鑰簽不出擁有者的 EIP-3009（R4-L-5），沒有繞過規劃（一）的路徑。

#### 審查中考慮但不建議

- **Exit 自動停用擁有者的所有委託**（Vault 讀 ExitManager，在 `requestedAt` 之後只接受界線內的委派憑證）：只對「附署金鑰加委派金鑰」同時被入侵有幫助，而且受同樣的回填限制（R4-H-1）；代價是 Vault 對 ExitManager 的新依賴與 `_trySettle` 的 gas。不建議。
- **委派金鑰可自行撤銷（單向縮減權限）**：安全但需要新簽名型別；現有的擁有者撤銷與政策清空已足夠。不建議。

#### 未能驗證

- 沒有編譯合約，stack too deep 與合約大小的增量只是估計（第 4.7 節已要求先做原型）。
- 沒有量測 gas、Base Sepolia `latest` 與 `safe` 的落後、時鐘漂移，第 10 節第 1、2、6 點的「還需要的證據」都是待做的實測。
- 沒有實測 claude.ai、Desktop、Claude Code 在授權頁多一個錢包簽名的行為（第 10 節第 7 點）。
- 沒有讀 Registry、Solver、DepositRouter、SourceRouter（第 8 節的重新部署清單依文件，未逐一核對）。
- 前端部分只核對了 `isEmbedded`（`useActiveWallet.ts:259`，只是前端判斷）與 `ALLOWED_TYPED_DATA`（`agent-typed-data.ts:356`）；新增的 `SpendingMandate`、`RevokeMandate`、`AgentPolicy` 都要加進白名單與測試。
- 審查期間工作樹有他人的未提交變更（`Backend/src/api/routes/index.js` 的出金與 Gasless 限流、`TODO.md` 等）；本審查引用的行號以 HEAD 為準，沒有受影響的結論。
