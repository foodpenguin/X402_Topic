# X402 設計缺陷修正規劃（F16~F20）

> **日期**: 2026-10-01
> **性質**: 實作前規劃。本文件不含程式碼變更。
> **前置閱讀**: [X402_Interface_Design.md](./X402_Interface_Design.md) §2、§6、§9、§12、§14、§15
> **狀態**: 待決策（見第 7 節），決策確認後依第 5 節分階段實作

---

## 0. 摘要

第四輪審計之後的架構複查發現 5 個設計缺陷（F16~F20）。其中 F16 使「免信任」實際上不成立，
F20 使「免審核」下的供應商可以被零成本掏空。這些缺陷不在個別函式的實作錯誤，而在資金流的
授權設計本身，因此修正會動到 Vault、Dispute、ExitManager、Registry 四個合約的介面。

**修正的核心思路只有一句話**：鏈上每一筆資金移動，都必須能追溯到當事人的簽名，
而不是信任某個角色的鍵入值。

修正後的效果：

| 面向 | 修正前 | 修正後 |
|------|--------|--------|
| 結算入帳 | 持 ROLE_SETTLEMENT 者可任意扣款 | 每筆扣款需使用者 + Gateway + 供應商三方簽名，任何人都可代送 |
| Gateway 死亡時供應商收入 | 最後一小時未入帳收入損失 | 供應商可自行上鏈結算，零損失 |
| 憑證驗證 | 需要 HMAC root key（無法安全分發） | 只需附署者公開地址 |
| 爭議求償上限 | 圈存上限 maxCap（可對未付款憑證求償） | 實際結算額（需出示鏈上結算證明） |
| 爭議賠付來源 | 供應商流動餘額（可被提光） | 流動餘額不足時由質押金補足 |
| owner 消失時 | 已回應的爭議永遠卡住，供應商無法 exit | 仲裁逾時後任何人可觸發預設裁決 |
| 單一帳戶異常 | 整個結算批次 revert，所有供應商收入卡死 | 該筆跳過並記錄，其餘照常入帳 |

### 0.1 撤回前一輪的兩項建議

1. **撤回「累積式授權（cumulativeCap）」修法。** 該方案讓使用者對每個供應商簽一個單調遞增的
   累計上限，鏈上檢查 `扣款 <= 累計上限 − 已入帳累計`。問題是：未用完的圈存額度
   （maxCap − 實際用量）與過期未使用的整筆圈存，都會永久留在累計上限裡。長期使用後，
   可被 Gateway 任意扣走的空間會累積到接近使用者全部餘額，防護形同虛設。
   改採**逐筆驗證**（見 §2.1），每筆圈存只能在其有效期附近被扣一次，且不超過該筆上限。
2. **撤回「LockAuthorization 加入 serviceId」。** 原本是想和 cumulativeCap 合併成一次 struct 變更。
   既然 cumulativeCap 撤回，單為 serviceId 改動 EIP-712 結構（連帶向量測試、三個合約、Gateway）
   不划算。本規劃**不變更任何 EIP-712 型別**，Macaroon 的 `service_id` caveat 隨 HMAC 一併移除，
   服務範圍由供應商自行在定價層面控管。

---

## 1. 缺陷清單

| 編號 | 簡稱 | 嚴重度 | 破壞的支柱 |
|------|------|--------|-----------|
| F16 | 結算扣款未綁定使用者授權 | 嚴重 | 免信任 |
| F17 | HMAC 憑證與免審核矛盾 | 高 | 純支付介面、免審核 |
| F18 | 爭議賠付無保證、可永久卡死、濫訴成本低 | 高 | 免信任（供應商側） |
| F19 | 結算批次毒化與 exit 競態 | 中 | 純支付介面（可用性） |
| F20 | 爭議金額未綁定實際結算額 | 高 | 免審核（供應商側） |

### F16 結算扣款未綁定使用者授權

`Vault.postSettlementBatch` 只檢查 `Σdebits == Σcredits + treasuryFee`，誰被扣、扣多少、
入帳給誰，全由 ROLE_SETTLEMENT 決定。

- **盜領路徑**：持 settlementPoster 金鑰者扣任意使用者的餘額，入帳給自己控制的「供應商」地址，
  再對該地址 `requestExit`。該地址沒有圈存，挑戰服務不會挑戰它，48 小時後 `finalizeExit`
  繞過 withdrawSigner 領出。整個 Vault 可在 48 小時內被清空。
- **架空逃生梯**：惡意 Gateway 在使用者 exit 期間送一筆假扣款，`finalizeExit` 付的是
  `min(claimable, 鏈上餘額)`，使用者領不到錢。
- **文件錯誤宣稱**：設計文件 §13.5 與 `signer/index.js` 註解寫「settlementPoster 洩漏 =
  無法偽造金額，最多 DoS 入帳」，實際上它是系統中權限最大的金鑰。exitChallenger 也在使用它。

### F17 HMAC 憑證與免審核矛盾

Macaroon 以 HMAC-SHA256 簽章，驗證者必須持有 root key。`core/macaroon.js` 的 `verify()`
呼叫的是 Gateway 自己的 signer，只能在 Gateway 內部運作。

- 第三方供應商要本地驗證就必須取得 root key；免審核下任何人都能成為供應商，等於公開 root key，
  任何人都能偽造憑證。設計文件 §6.1「供應商完全本地驗證」實際上做不到。
- Macaroon 的核心價值「可衰減委派」需要鏈式 HMAC，目前實作是單次 HMAC，並未提供。
- 系統同時維護兩種憑證格式：HMAC Macaroon 與 x402 `PaymentPayload`（LockAuthorization + 簽名），
  供應商需實作兩套驗證。

### F18 爭議賠付無保證、可永久卡死、濫訴成本低

- **F18-1 賠付來源**：退款從供應商在 Vault 的流動餘額扣。爭議窗口 14 天，供應商每小時可提領，
  可以先提光再被告。`executeDisputeRefund` 餘額不足時 revert，連帶 `resolveDispute` /
  `autoResolve` 整筆 revert（slash 也不會發生），爭議永遠無法結案。被 slash 的 USDC 留在
  Registry，從未賠給使用者。
- **F18-2 仲裁無期限**：供應商提交證據後只有 owner 能裁決。owner 消失（正是 exit 要防的情境）時
  爭議永遠開著，`activeDisputeCount` 永不歸零，該供應商的 `finalizeExit` 與 `completeUnstake`
  永遠被擋。
- **F18-3 凍結範圍過大**：Gateway 在供應商有任何進行中爭議時拒絕**全部**出金，
  ExitManager 也整筆拒絕 finalize。一張小額憑證的爭議就能凍結供應商所有收入。
- **F18-4 無保證金**：開爭議只需 gas，濫訴無成本。

### F19 結算批次毒化與 exit 競態

- **批次毒化**：批次中任一使用者鏈上餘額不足，整批 revert。settlementPoster 標記 FAILED 後
  下一輪以相同成員重組，永遠失敗，全體供應商收入卡死。poster 沒有逐戶預檢。
- **觸發路徑一**：Indexer 未處理 `GasPaidFromBalance`，Gas 代付後 Redis 餘額 > 鏈上餘額，
  使用者可用不存在的鏈上餘額簽發憑證。
- **觸發路徑二（exit 競態）**：`requestExit` 不凍結餘額，使用者可在 exit 期間持續簽發憑證。
  最後一刻結算、尚未上鏈的那筆，使用者先 finalize 領走，之後該筆扣款注定失敗。
- **文件錯誤取捨**：設計文件 §15.9 寫「挑戰服務只挑 LOCKED，已結算者再挑戰等於重複扣減」。
  這是錯的：`finalizeExit` 付的是 `min(claimable, 鏈上餘額)`，挑戰「已結算但未上鏈」的圈存
  不會重複扣款，反而是必要的。

### F20 爭議金額未綁定實際結算額（本次新發現）

`Dispute.openDispute` 只要求 `disputedAmount <= auth.maxCap`，不檢查該憑證是否結算過、實際扣了多少。

- **零成本掏空**：使用者對供應商 P 圈存 100 USDC，從不使用，讓它過期（鏈下全額退回）。
  14 天內以 SERVICE_NOT_DELIVERED 開爭議求償 100。P 若未在證據期（最短 1 天）內上鏈回應，
  任何人可呼叫 `autoResolve`，從 P 的餘額轉走 100 —— 但 P 從未收到這筆錢。
- **超額求償**：maxCap 10、實際用量 1 的憑證，可求償 10。
- 免審核下供應商必須監控並回應每一筆（包括捏造的）爭議，否則被掏空。

---

## 2. 修正設計

### 2.1 F16：結算改為逐筆三方簽名驗證

#### 新介面

```solidity
struct SettlementItem {
    X402Types.LockAuthorization auth;   // 使用者簽發時的圈存授權（型別不變）
    bytes userSig;                      // 使用者對 auth 的簽名
    bytes gatewaySig;                   // Gateway 附署（證明此圈存的資金已在鏈下保留）
    X402Types.UsageReport report;       // 供應商用量回報（型別不變）
    bytes providerSig;                  // 供應商對 report 的簽名
}

function postSettlementBatch(SettlementItem[] calldata items) external returns (uint256 batchSeq);
```

**取消 ROLE_SETTLEMENT，改為無須許可**：任何人都能代送，因為每筆資料都已由當事人簽名。
Gateway 死亡時，供應商可以拿著手上的憑證與自己的 UsageReport 自行上鏈結算。

#### 每筆驗證規則

| 檢查 | 失敗原因碼 |
|------|-----------|
| `ECDSA.recover(lockDigest, userSig) == auth.user` | `INVALID_USER_SIG` |
| `isValidAttestationSigner(ECDSA.recover(lockDigest, gatewaySig))` | `INVALID_ATTESTATION` |
| `ECDSA.recover(reportDigest, providerSig) == auth.provider` | `INVALID_PROVIDER_SIG` |
| `report.macaroonId == auth.macaroonId` | `MACAROON_MISMATCH` |
| `0 < report.actualAmount <= auth.maxCap` | `INVALID_AMOUNT` |
| `block.timestamp <= auth.expiresAt + SETTLEMENT_GRACE` | `DEADLINE_PASSED` |
| `(auth.user, auth.nonce)` 未使用過 | `ALREADY_SETTLED` |
| `_userBalances[auth.user] >= report.actualAmount` | `INSUFFICIENT_BALANCE` |

- 為何要求 Gateway 附署：防止使用者雙花。若只要求使用者簽名，使用者可以另簽一張沒經過 Gateway
  的圈存給自己控制的供應商地址，搶先上鏈把餘額轉走，讓 Gateway 已經圈存給正牌供應商的那筆落空。
- 為何要求供應商簽名：扣款金額由供應商簽名的 UsageReport 決定，Gateway 單方面無法更改金額。

#### 失敗時跳過，不 revert（同時修 F19 批次毒化）

任一筆驗證失敗只跳過該筆，發出 `SettlementItemRejected(macaroonId, user, reasonCode)`，
nonce 不標記使用，可於期限內重送。只有結構性錯誤（空陣列）才 revert。

成功的筆數：
```
_userBalances[user]     -= actual
fee                      = actual * settlementFeeBps / 10000
_userBalances[provider] += actual - fee
_treasuryBalance        += fee
emit SettlementItemApplied(batchSeq, macaroonId, user, provider, actual, fee)
```

#### 防重放：每使用者 nonce 位元圖

`mapping(address user => mapping(uint256 word => uint256 bitmap))`，`word = nonce >> 8`，
`bit = nonce & 255`。比 `mapping(bytes32 => bool)`（每筆新 slot 約 22,100 gas）便宜一個數量級。

**連帶變更**：`LockAuthorization.nonce` 改為**每使用者遞增**，由 Gateway 在 prepare 時指派。
目前實作是 `keccak(macaroonId) mod 2^64`（隨機值，每筆都落在新的 word，位元圖失去意義）。
型別不變，只改指派方式。

#### 結算期限 SETTLEMENT_GRACE

`expiresAt + SETTLEMENT_GRACE` 之後該筆圈存永遠無法被扣款。這是 F16 防護的上界來源：
Gateway（或任何人）最多只能扣「使用者在最近 TTL + GRACE 時間內簽署且附署過的圈存」，
每筆不超過其 maxCap，且只能扣一次。

**連帶變更**：鏈下過期退款從 `expiresAt` 延後到 `expiresAt + SETTLEMENT_GRACE`。
在此之前資金維持圈存，否則可能發生「鏈下已退回、鏈上又被結算」的帳本衝突。

#### 鏈上費率

`settlementFeeBps` 改為 Vault 的鏈上參數（owner 設定，上限 1000 bps）。
目前費率由 Gateway 的 `SETTLEMENT_FEE_BPS` 環境變數決定（預設 0），屬於 Gateway 單方可改的值。

#### 結算 Merkle root（供 F20 使用）

每批對**成功入帳**的項目建立 Merkle tree，葉節點為
`keccak256(bytes.concat(keccak256(abi.encode(macaroonId, user, provider, actualAmount))))`
（OpenZeppelin 建議的雙重雜湊，防第二原像攻擊）。鏈上儲存
`_settlementBatches[batchSeq] = { root, postedAt }`，每批一次 SSTORE。
`batchSeq` 由鏈上遞增，不由呼叫者提供，避免無須許可下的撞號。
內部節點採排序配對雜湊，與 OpenZeppelin `MerkleProof.verify` 相容。

#### 原有 `batchRoot` 冪等鍵

防重放改由 nonce 位元圖承擔，`_postedBatches` 與 `isBatchPosted` 移除。
重送同一批資料時所有項目以 `ALREADY_SETTLED` 跳過，結果冪等。
新增 `isLockSettled(user, nonce)` 供 settlementPoster 啟動時對帳。

#### Gas 估算（實作時以 `forge test --gas-report` 實測校正）

| 項目 | 每筆約略 gas |
|------|-------------|
| 3 次 ecrecover | 9,000 |
| EIP-712 雜湊 2 個 struct | 3,000 |
| calldata 約 770 bytes | 12,000 |
| nonce 位元圖（攤提） | 3,000 |
| 餘額寫入（同批同帳戶為 warm） | 3,000~8,000 |
| Merkle 葉與樹 | 500 |
| **合計** | **約 30,000~35,000** |

每筆憑證（涵蓋最長 1 小時的工作階段，非每次請求）在 Base 等 L2 上約 0.001~0.002 美元。
**L1 主網不經濟**，部署目標明確定為 L2，並寫入設計文件。單筆交易建議上限 200 筆。

#### 為何不維持角色制、改由鏈下風控

角色制下，「免信任」的成立依賴 settlementPoster 金鑰永不洩漏且 Gateway 永不作惡，
這正是 exit 逃生梯要擺脫的假設。逐筆簽名讓結算路徑本身不需要任何信任，Gateway 只是代送者。
修正後 settlementPoster 金鑰沒有任何特權，只是付 gas 的帳戶，挑戰服務繼續使用它也沒有問題。

### 2.2 F17：憑證改為 ECDSA 附署

#### 憑證格式

採用 x402 v2 `PaymentPayload`，經 `PAYMENT-SIGNATURE` header 傳給供應商：

```json
{
  "x402Version": 2,
  "accepted": { "scheme": "batch-settlement", "network": "eip155:84532", "...": "..." },
  "payload": {
    "authorization": { "user": "...", "provider": "...", "macaroonId": "...",
                       "maxCap": "...", "chainId": 84532, "expiresAt": 0, "nonce": "..." },
    "signature": "0x<userSig>",
    "gatewayAttestation": "0x<gatewaySig>"
  }
}
```

`payload` 比現行定義多一個 `gatewayAttestation` 欄位。這是唯一的格式變更。

#### 供應商本地驗證步驟（取代 HMAC）

1. 重算 LockAuthorization 的 EIP-712 digest
2. `recover(digest, gatewayAttestation)` 屬於有效附署者集合
3. `recover(digest, signature) == authorization.user`（供應商自行上鏈結算時需要，必須先驗）
4. `expiresAt > now`、`provider == 自己`、`maxCap >= 本次預估費用`、`chainId` 相符

有效附署者集合的取得方式：查 x402 `/supported` 回應的 `signers` 欄位（快速），
或直接讀鏈上 `Vault.isValidAttestationSigner`（不需信任 Gateway）。

#### 附署者集合集中到 Vault

目前 Dispute 與 ExitManager 各自維護一份 `_validAttestationSigners`（F13 修復時複製了兩份），
加上 F16 後 Vault 也需要，會變成三份。改為**只由 Vault 維護**，ExitManager 讀取 Vault；
Dispute 在 F20 修正後不再需要附署驗證（見 §2.5）。避免三份集合輪換不同步。

#### 保留與移除

| 保留 | 移除 |
|------|------|
| `macaroonId` 識別碼與所有相關欄位、Redis key、`MacaroonTicket` 資料表 | `core/macaroon.js` 的 HMAC 簽發與驗證 |
| 「先圈存、再持憑證找供應商」的流程 | `MACAROON_ROOT_KEY` 設定 |
| | `MacaroonTicket.gatewaySignature`、`rootKeyId` 欄位 |
| | `Authorization: L402 <macaroon>` 傳輸方式（L402 原意是 Macaroon + Lightning preimage，本系統沒有 Lightning） |

新增 `core/credential.js` 作為供應商端參考驗證實作，並在設計文件 §6.1 說明「macaroonId 為憑證識別碼，沿用歷史名稱」。

#### 未改變的性質

新憑證仍是持有者憑證（bearer token），被截取者可在 maxCap 與有效期內使用。
與 Macaroon 相同，不是此次修正引入的退步。以短 TTL（最長 1 小時）與上限控制損失。

### 2.3 F18：爭議機制

#### F18-1 賠付來源：流動餘額優先、質押金補足、不 revert

```
paid      = min(refundAmount, 供應商 Vault 餘額)      // Vault.executeDisputeRefund 回傳實付額
shortfall = refundAmount - paid
if shortfall > 0:
    comp  = Registry.compensate(provider, user, shortfall)   // 從質押金轉入 Vault 記給使用者
    unpaid = shortfall - comp                                // 仍不足則記錄並發事件，不 revert
```

- Vault 新增無須許可的 `depositFor(beneficiary, amount)`：先 `transferFrom` 再入帳，
  不會破壞償付不變式。Registry 以此將質押金轉入 Vault 並記給使用者。
- Vault 新增 `depositToTreasury(amount)`：懲罰性 slash 的 USDC 改轉入國庫，不再滯留 Registry。
- 補償性扣除（賠給使用者）與懲罰性 slash（入國庫）分開：補償額上限為爭議金額
  （F20 修正後即實際付款額），不受 `maxSlashBps` 限制；懲罰性 slash 仍受限。
- `DisputeInfo` 新增 `paidFromBalance`、`paidFromStake`、`unpaid` 三欄供稽核。

#### F18-2 仲裁期限

新增 `ARBITRATION_PERIOD`。證據期結束後超過此期限仍未裁決，任何人可呼叫
`resolveByTimeout(disputeId)` 以預設結果結案（預設結果待決策，見第 7 節）。
修正後每筆爭議必定在 `證據期 + 仲裁期` 內終結，供應商的 exit 與解質押不會被永久阻擋。

#### F18-3 凍結範圍縮小為爭議金額

- Dispute 新增 `_activeDisputedAmount[provider]` 與 view `getProviderDisputedAmount(provider)`。
- ExitManager `finalizeExit`：由「有爭議就 revert」改為
  `payout = min(claimable, 鏈上餘額 − activeDisputedAmount)`。
- Gateway 供應商出金上限：`min(Redis, 鏈上) − activeDisputedAmount`，不再整筆拒絕。
- `Registry.completeUnstake` 維持「無進行中爭議才可解質押」：質押金是補償的最後防線，
  且 F18-2 已保證爭議必定終結，不會永久卡住。

#### F18-4 爭議保證金

- 開爭議時從使用者 Vault 餘額保留保證金：Vault 新增 `reserveDisputeBond` /
  `releaseDisputeBond` / `forfeitDisputeBond`（ROLE_DISPUTE），資金移到 `_bondHeld` 帳戶。
- 使用者勝訴或部分勝訴：退還；REJECTED：沒收給供應商；仲裁逾時：依預設結果處理。
- **償付不變式擴充為** `Σ帳戶餘額 + 國庫 + _bondHeld == Vault 實際持有 USDC`。
- 保證金金額待決策（見第 7 節）。

#### 供應商曝險控制（Gateway 風控，非鏈上）

F18-1 讓質押金成為補償後盾，但供應商的可爭議曝險（爭議窗口內的已結算收入）可能遠大於質押金。
Gateway 在 prepare 時檢查：該供應商於爭議窗口內的已結算總額超過 `質押金 × 倍數` 時，
拒絕為其簽發新憑證。這是風控措施而非安全保證，鏈上機制（質押補償）不依賴它。
鏈上強制的「收入延遲提領」更強，但需要按時間分桶記帳，列為後續版本議題。

### 2.4 F19：批次毒化與 exit 競態

1. **鏈上**：§2.1 的「失敗跳過」從結構上消除批次毒化。
2. **settlementPoster**：上鏈前以 `eth_call` 模擬，或逐筆檢查簽名與鏈上餘額。不合格者隔離
   （不放入本批），期限前持續重試；`DEADLINE_PASSED` 時發出告警。
3. **挑戰服務篩選條件**：由「`status = LOCKED`」改為
   「`LOCKED` 或（`SETTLED` 且尚未在鏈上入帳）」，並更正設計文件 §15.9 的錯誤取捨。
4. **exit 期間停止簽發**：Indexer 監聽 `ExitRequested` 寫入 Redis 標記，prepare 與簽發時檢查，
   有進行中 exit 的帳戶拒絕簽發（新錯誤碼）。exit 取消或完成時清除。
5. **Indexer 補 `GasPaidFromBalance`**：同步扣減 Redis 與 PG 餘額，消除觸發路徑一。
6. **參數約束**：ExitManager 要求 `challengePeriod > SETTLEMENT_GRACE`，讀取 Vault 常數，
   於 `initialize` 與 `setChallengePeriod` 中檢查。理由：exit 發起前簽發的圈存最晚在
   `requestedAt + TTL + GRACE` 前上鏈，必須早於 `claimableAt = requestedAt + TTL + challengePeriod`，
   finalize 時鏈上餘額才已反映這些結算。

### 2.5 F20：爭議金額綁定實際結算額

#### 新介面

```solidity
struct SettlementLeaf {
    bytes32 macaroonId;
    address user;
    address provider;
    uint256 actualAmount;
}

function openDispute(
    SettlementLeaf calldata leaf,
    uint256 batchSeq,
    bytes32[] calldata proof,
    DisputeReason reason,
    uint256 disputedAmount,
    bytes32 evidenceHash
) external returns (bytes32 disputeId);
```

#### 檢查

| 檢查 | 目的 |
|------|------|
| `msg.sender == leaf.user` | 本人才能開 |
| `MerkleProof.verify(proof, root[batchSeq], leafHash)` | 該筆確實在鏈上結算過 |
| `disputedAmount <= leaf.actualAmount` | 求償上限是實際付款額，不是 maxCap |
| `block.timestamp <= postedAt[batchSeq] + DISPUTE_WINDOW` | 窗口改從結算時間起算 |
| `macaroonId` 未曾開過爭議 | 冪等 |

#### 效果

- 未結算的憑證（包括過期未使用、已退款的）無法開爭議，零成本掏空路徑消失。
- 求償上限等於實際付款額。
- **Dispute 不再需要 LockAuthorization 與附署驗證**：結算葉節點只可能經三方簽名驗證後產生，
  當事人與金額都由它決定。Dispute 的 `_validAttestationSigners`、
  `setGatewayAttestationSigner`、`revokeAttestationSigner` 一併移除。
- SERVICE_NOT_DELIVERED 的語意變得清楚：「供應商已結算（聲稱已交付），但使用者主張未交付」。
- 證明資料可由任何人從 `SettlementItemApplied` 事件重建，Gateway 另提供 API 便利取得，
  使用者不依賴 Gateway 也能自行組出證明。

---

## 3. 參數與常數一覽

| 參數 | 位置 | 建議值 | 現值 | 說明 |
|------|------|--------|------|------|
| `SETTLEMENT_GRACE` | Vault 常數 | 2 小時 | 無 | 圈存到期後可上鏈結算的寬限；也是鏈下退款延後的時間 |
| `settlementFeeBps` | Vault 參數（owner） | 沿用現值，上限 1000 | Gateway 環境變數，預設 0 | 平台手續費 |
| `DISPUTE_WINDOW` | Dispute 常數 | 72 小時（自結算起算） | 14 天（自 expiresAt 起算） | 待決策 |
| `ARBITRATION_PERIOD` | Dispute 參數 | 7 天 | 無 | 待決策 |
| 仲裁逾時預設結果 | Dispute | 維持現狀（不退款、保證金退還） | 無 | 待決策 |
| 爭議保證金 | Dispute 參數 | `max(0.1 USDC, 爭議金額 × 10%)` | 無 | 待決策 |
| `MIN_CHALLENGE_PERIOD` | ExitManager | 12 小時，且須大於 SETTLEMENT_GRACE | 12 小時 | 新增約束 |
| 單筆交易結算上限 | settlementPoster | 200 筆 | 500（含 netting） | 改為逐筆後需下修 |

---

## 4. 影響範圍

### 4.1 合約

| 檔案 | 變更 |
|------|------|
| `Vault.sol` / `IVault.sol` | 重寫 `postSettlementBatch`（無須許可、逐筆驗證、跳過語意、Merkle root、nonce 位元圖、鏈上費率）；移除 `ROLE_SETTLEMENT`、`_postedBatches`；新增附署者集合、`depositFor`、`depositToTreasury`、保證金三函式、`isLockSettled`、`getSettlementBatch`；`executeDisputeRefund` 改為回傳實付額、不 revert |
| `Dispute.sol` / `IDispute.sol` | `openDispute` 改為結算證明；新增仲裁逾時、保證金、`_activeDisputedAmount`、賠付三欄；移除附署者集合 |
| `Registry.sol` / `IRegistry.sol` | 新增 `compensate`（質押金經 `depositFor` 轉給使用者）；懲罰性 slash 改經 `depositToTreasury` 入國庫 |
| `ExitManager.sol` / `IExitManager.sol` | 附署者改讀 Vault；finalize 扣除爭議保留額；挑戰期約束 |
| `X402Types.sol` | **型別不變**；新增 `SettlementLeaf` 雜湊 helper |
| `PaymentGateway.sol` | 不變 |

### 4.2 Gateway 與資料層

| 檔案 | 變更 |
|------|------|
| `core/macaroon.js` → `core/credential.js` | 移除 HMAC，改為 ECDSA 憑證驗證 |
| `api/services/issuanceService.js` | nonce 改為每使用者遞增（DB 計數器，交易內配發）；回傳憑證格式；exit 期間拒絕；供應商曝險上限 |
| `workers/settlementPoster.js` | 改為逐筆組裝 `SettlementItem`；預檢與隔離；處理逐筆拒絕事件；保存 Merkle 葉節點 |
| `workers/expiryCron.js` | 退款時點改為 `expiresAt + SETTLEMENT_GRACE` |
| `workers/exitChallenger.js` | 篩選條件納入已結算未上鏈 |
| `api/services/withdrawService.js` | 供應商出金扣除爭議保留額，不再整筆拒絕 |
| `indexer/handlers.js` | 新增 `SettlementItemApplied` / `SettlementItemRejected`（含供應商自行上鏈的項目）、`GasPaidFromBalance`、保證金事件；爭議結案同步扣減供應商餘額（現行漏扣） |
| `api/routes/index.js` | 新增爭議相關端點（含取得結算證明），一併補上目前缺少的 `/disputes` 系列 |
| `signer/index.js` | 移除 HMAC；更正 settlementPoster 權限註解 |
| `prisma/schema.prisma` + `migrations/003_*.sql` | `User.lockNonceCounter`；`MacaroonTicket` 新增 `macaroonIdHash`（bytes32，建索引，順帶解決線性掃描問題）、`onChainSettledAt`、`settlementTxHash`，移除 `gatewaySignature`、`rootKeyId`；`(userAddress, lockNonce)` 唯一；`SettlementBatch` 改存 `batchSeq` 與 Merkle 葉節點；`Dispute` 新增保證金與賠付欄位 |

### 4.3 文件

| 文件 | 章節 |
|------|------|
| `X402_Interface_Design.md` | §1 技術決策（部署目標 L2）、§2.0/§2.2/§2.6、§3、§6.1、§9、§10.2（payload 加 gatewayAttestation）、§12.0（登記 F16~F20）、§13.2/§13.3/§13.5（更正）、§14、§15（更正 §15.9） |
| `Gateway_interface.yaml` | 憑證格式、移除 L402 header、爭議請求改為結算證明、新錯誤碼 |
| `Redis_key_struct.txt` | exit 進行中標記、退款時點 |

---

## 5. 實作階段

| 階段 | 內容 | 完成條件 |
|------|------|----------|
| **0. 文件定案** | 本規劃決策項確認；設計文件登記 F16~F20 並標註錯誤宣稱 | 第 7 節決策全部確認 |
| **1. 合約** | Vault → Registry → Dispute → ExitManager 依相依順序修改，含全部測試與 invariant | `forge test` 全過、0 警告、第 6 節合約測試全數通過、缺陷重現驗證完成 |
| **2. Gateway 與 Schema** | 憑證、nonce、issuance、poster、expiry、challenger、withdraw、indexer、爭議 API、migration 003 | Gateway 測試全過、EIP-712 向量測試通過（型別不變，但需新增 nonce 指派與 SettlementLeaf 雜湊向量） |
| **3. 同步與審計** | YAML、設計文件、Redis 文件同步；全系統審計 | 文件與實作一致、審計報告更新至設計文件 §15 |

順序理由：合約介面是 Gateway 的依賴，先凍結合約；三個合約之間的相依為
Vault（被所有人呼叫）→ Registry（呼叫 Vault）→ Dispute（呼叫兩者）→ ExitManager（讀取 Vault 與 Dispute）。

**不在本規劃範圍**（維持原優先順序另行處理）：部署腳本、`SolverFunded` 事件處理、真實環境整合測試、
前端串接、WebSocket、主網前置條件（Timelock、KMS、多 RPC、Redis HA、外部審計）。
其中 `SolverFunded` 與本次 Indexer 修改相鄰，若改動量小可於階段 2 一併納入。

---

## 6. 測試與驗收

### 6.1 攻擊回歸測試（每項對應一個缺陷的實際攻擊路徑）

| 測試 | 驗證 |
|------|------|
| `test_attack_F16_compromisedPoster_cannotDebitWithoutUserSig` | 無使用者簽名的扣款一律跳過 |
| `test_attack_F16_fakeSettlement_cannotDefeatExit` | 惡意 Gateway 無法以假結算架空 exit |
| `test_attack_F16_userDoubleSpend_lockWithoutAttestation` | 未經附署的圈存無法上鏈 |
| `test_attack_F16_replaySettledLock` | 同一 (user, nonce) 只能扣一次 |
| `test_attack_F16_settleAfterGrace` | 超過寬限期無法扣款 |
| `test_F16_providerSelfPost_whenGatewayDead` | 供應商可自行上鏈結算 |
| `test_attack_F20_disputeUnsettledMacaroon` | 未結算憑證無法開爭議 |
| `test_attack_F20_disputeExceedsActual` | 求償不得超過實際付款額 |
| `test_F18_providerDrained_compensatedFromStake` | 流動餘額不足時由質押金補足，且不 revert |
| `test_F18_arbitratorAbsent_timeoutUnblocksExit` | 仲裁逾時後供應商可 exit |
| `test_F18_freezeOnlyDisputedAmount` | 爭議只保留爭議金額 |
| `test_F18_bondForfeitedOnReject` | 駁回時保證金歸供應商 |
| `test_F19_insufficientBalance_skipsItemNotBatch` | 單筆失敗不影響同批其他項目 |
| `test_F19_challengePeriodMustExceedGrace` | 參數約束生效 |

### 6.2 不變式

- **償付不變式（擴充）**：`Σ帳戶餘額 + 國庫 + 保證金 == Vault 實際持有`。handler 納入
  逐筆結算（含跳過）、`depositFor`、`depositToTreasury`、保證金、質押補償、exit。
- **使用者扣款上界（新增）**：每位使用者經結算被扣總額 ≤ 其簽署且附署的圈存 maxCap 總和。
  以 handler 的 ghost 變數追蹤。這是 F16 修正的直接數學表述。
- **Solver 不變式**：不變。

### 6.3 缺陷重現驗證

延續先前做法：修正完成後，將 F16（還原為角色制無簽名扣款）與 F20（還原為 maxCap 上限）
暫時放回，確認 6.1 對應測試與 6.2 不變式確實失敗，再還原。

---

## 7. 需要決策的事項

| # | 事項 | 選項 | 建議 | 理由 |
|---|------|------|------|------|
| 1 | 仲裁逾時預設結果 | (a) 維持現狀：不退款、保證金退還 (b) 全額退款 (c) 對半 | (a) | 仲裁者缺席是平台責任，不歸咎任一方；選 (b) 會讓使用者對任何「供應商已回應」的爭議享有免費選擇權。使用者自己的餘額仍有 exit 保護 |
| 2 | 爭議保證金 | 固定額 / 比例 / 兩者取大 | `max(0.1 USDC, 10%)` | 固定額對微支付過重，純比例在小額時嚇阻不足 |
| 3 | `DISPUTE_WINDOW` | 維持 14 天 / 縮短 | 72 小時，自結算起算 | 兩種爭議理由都可即時判斷；縮短窗口直接降低供應商曝險與質押需求 |
| 4 | `SETTLEMENT_GRACE` | 1~6 小時 | 2 小時 | 需大於結算週期（1 小時）加上鏈延遲；越長則未使用圈存退款越慢 |
| 5 | `ARBITRATION_PERIOD` | 3~14 天 | 7 天 | 給人工仲裁足夠時間，同時保證爭議在約 10 天內終結 |
| 6 | 供應商曝險控制 | Gateway 風控 / 鏈上收入延遲提領 | 先做 Gateway 風控 | 鏈上延遲提領需時間分桶記帳，複雜度高，列為後續版本 |
| 7 | 部署目標 | 寫明 L2 限定 | 是 | 逐筆驗證在 L1 每筆約 1 美元以上，不經濟 |
