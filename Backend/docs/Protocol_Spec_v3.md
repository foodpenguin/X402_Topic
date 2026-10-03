# X402 協議規格 v3（TASK-PLAN-01 定案）

> 日期：2026-10-03。本文件把 `AGENTS.md` 的 D1～D22 轉成可驗證的時間窗、簽名、帳本與狀態轉移規則，
> 是 v3 合約與後端實作的依據。與 `X402_Interface_Design.md`、`Defect_Fix_Plan.md` 的舊描述衝突時，以本文件為準。
> 「實作狀態」只記錄於 `IMPLEMENTATION_PROGRESS.md` 與 `TODO.md`，本文件只定義規則。

## 1. 角色、權限與失效後果

| 角色 | 可做的事 | 不能做的事 | 失效／作惡時的後果與退路 |
|------|---------|-----------|------------------------|
| 使用者（EOA） | 入金、簽 `LockAuthorization`、出金、開爭議、Exit | 取回已授權且仍在結算期限內的應付款 | — |
| 供應商（EOA，已質押） | 驗證憑證、簽 `UsageReport`、取得收入、回應爭議、寬限期後自行送鏈結算 | 收取超過 `maxCap` 或未經使用者與 Gateway 附署的款項 | 對同一憑證簽兩份不同金額可被任何人舉證罰沒（§6.4） |
| Gateway 附署金鑰 | 對圈存附署（保證鏈下已保留資金）、對結算金額附署 | 單獨扣款：每筆結算仍需使用者與供應商簽名 | 失聯：供應商於寬限期後憑自存證據自行送鏈；使用者以 Exit 取回 |
| Gateway 出金簽署金鑰 | 簽 `WithdrawProof`，金額受鏈上帳戶可用餘額限制 | 動用他人餘額 | 失聯：Exit |
| 結算代送者（任何人） | 代付 gas 送出已簽名的結算項目 | 更改金額或對象 | 無特權 |
| owner（治理） | 升級、設定附署者／出金簽署者／費率／期限、暫停入出金、仲裁 | 暫停逐筆結算或 Exit | 測試網為單一 EOA、無 timelock：**可即時取走資金，屬已揭露的信任假設**（D17） |

停用模組：`ROLE_PAYMENT_GATEWAY`、`ROLE_CROSS_CHAIN` 不授予（D10、D11）；只支援 USDC（D9）；只支援 EOA 簽名（D12）。

## 2. 參數

| 參數 | 值 | 位置 | 來源 |
|------|----|------|------|
| `MAX_MACAROON_TTL` | 3600 秒 | Vault 常數 | 既有 |
| `REPORT_GRACE` | 900 秒 | Gateway 設定 `REPORT_GRACE_SECONDS` | 本規格 |
| `SETTLEMENT_GRACE` | 2 小時 | Vault 常數 | D4 |
| `SELF_SETTLE_WINDOW` | 2 小時 | Vault 常數 | 本規格（D14 的「之後」需有終點） |
| `MAX_SETTLEMENT_FEE_BPS` | 1000 | Vault 常數 | F16 |
| `settlementFeeBps` | 預設 0 | Vault 參數（owner） | F16 |
| `DISPUTE_WINDOW` | 72 小時，自 `postedAt` | Dispute 常數 | D3 |
| `evidencePeriod` | 1～7 天，預設 2 天 | Dispute 參數 | 既有 |
| `ARBITRATION_PERIOD` | 7 天，自證據期結束 | Dispute 常數 | D5 |
| 爭議保證金 | `max(100000, disputedAmount / 10)`（整數除法，最小單位） | Dispute | D2 |
| `EQUIVOCATION_SLASH_BPS` | 1000（質押的 10%，另受 `maxSlashBps` 限制） | Dispute 常數 | D14 |
| `challengePeriod` | 12 小時～7 天，且必須 > `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | ExitManager | D4、F19 |
| 解質押冷卻 | 7 天，且須晚於 `lastSettledAt + DISPUTE_WINDOW` | Registry | F18 |
| 供應商曝險上限 | `質押 × PROVIDER_EXPOSURE_MULTIPLIER`（預設 10） | Gateway 設定 | D6 |

金額一律為 USDC 最小單位（6 位小數）的整數；API 以字串傳遞。

## 3. 時間線

以 `E = auth.expiresAt` 為基準：

```
簽發            E            E+15m          E+2h                 E+4h
 |--- 憑證有效 ---|-- 回報寬限 --|              |                    |
 |<----------- 階段一：需 Gateway 結算附署 ----->|<- 階段二：供應商 ->|  之後：不可再結算
 |                                             |   可自行送鏈       |  未結算圈存釋放
```

| 時點 | 規則 |
|------|------|
| `now ≤ E` | 憑證有效；供應商可提供服務 |
| `now ≤ E + REPORT_GRACE` | Gateway 接受 `UsageReport`。接受後回傳結算附署與完整證據包 |
| `now ≤ E + SETTLEMENT_GRACE`（階段一） | 鏈上結算必須附 Gateway 結算附署。任何人可代送 |
| `E + SETTLEMENT_GRACE < now ≤ E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`（階段二） | 鏈上結算不需結算附署；仍需使用者簽名、圈存附署、供應商簽名 |
| `now > E + 4h`（`settleDeadline`） | 該憑證永遠不能再結算，債務消滅 |

**圈存釋放規則（鏈下，唯一規則）**：

1. Gateway 在回報期限內接受回報金額 `X`（`0 ≤ X ≤ maxCap`）：立即消費 `X`、釋放 `maxCap − X`。`X = 0` 時全額釋放、不送鏈上（D15）。
2. 回報期限內沒有回報：圈存保留到 `settleDeadline`。期間若鏈上出現該憑證的結算紀錄（供應商自行送鏈金額 `Y`），依紀錄消費 `Y`、釋放 `maxCap − Y`；否則在 `settleDeadline` 後全額釋放。
3. 不存在「寬限期一到即無條件退款」。規則 2 的等待是 D14 的必然結果：供應商在 `E + 4h` 前都可能合法送鏈。

**規則 1 的殘餘風險**：Gateway 已依 `X` 釋放餘額後，供應商在階段二以另一份簽名送出 `Y ≠ X`。這構成雙簽（§6.4）：鏈上依 `Y` 扣款，
Indexer 依鏈上事實入帳差額，使用者可用餘額可能為負並被標記；任何人可憑兩份簽名罰沒供應商並補償使用者。上界為 `maxCap`。
Gateway 正常運作時在階段一內（每小時批次）就會把 `X` 上鏈，之後同一 `macaroonId` 不能再結算。

**Exit 與結算**：`claimableAt = requestedAt + MAX_MACAROON_TTL + challengePeriod`，且 `challengePeriod > 4h`。
發起 Exit 前簽發的憑證，其 `settleDeadline ≤ requestedAt + 1h + 4h < claimableAt`，因此全部債務都能在可領取前由 Gateway 或供應商送鏈，
`requestExit(amount)` 的 `amount` 不得超過當下可用餘額。`finalizeExit` 支付 `min(claimable, 鏈上可用餘額 − 已挑戰總額)`：
被挑戰的圈存上限自領取當下的餘額保留，留在 Vault（之後可再出金或 Exit 取回未被結算的部分）。
發起 Exit 後 Gateway 停止為該帳戶簽發；若仍有（例如 Indexer 落後時簽發的）憑證，以挑戰保留。
Indexer 停滯（進度超過 `INDEXER_STALE_MS` 未更新或最近一輪失敗）時，Gateway 停止所有簽發與出金。
結算與 Exit 都不受 pause 影響（D16）。

## 4. 簽名

共用 domain A：`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`。
出金 domain B：`{ name: "X402Vault", version: "1", chainId, verifyingContract: Vault }`。
所有簽名為 65-byte、low-s、`v ∈ {27, 28}` 的 ECDSA；後端入口接受 64-byte（EIP-2098）但一律展開後才驗證與保存。

| 型別（domain） | 欄位 | 簽署者 | 驗證者 | 防重放 |
|---------------|------|--------|--------|--------|
| `LockAuthorization`（A） | `address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce` | 使用者；Gateway 附署金鑰對**同一 digest** 簽名（圈存附署） | 後端、Vault、ExitManager、供應商 | `macaroonId` 鏈上逐筆紀錄；`expiresAt`；domain |
| `UsageReport`（A） | `bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt` | 供應商 | 後端、Vault、Dispute | 同上 |
| `SettlementAttestation`（A） | `bytes32 macaroonId, uint256 actualAmount` | Gateway 附署金鑰（結算附署） | Vault（階段一） | 同上 |
| `AuthQuery`（A） | `address account, string macaroonId, uint256 timestamp`（`macaroonId` 為請求路徑上的 ID 字串；整批匯出為 `"*"`） | 帳戶持有人 | 後端 | 時間窗 |
| `WithdrawRequest`（A） | `address account, uint256 amount, uint256 timestamp` | 帳戶持有人 | 後端 | 時間窗＋digest 一次性 |
| `WithdrawProof`（B） | `address account, uint256 amount, address token, uint256 deadline, uint256 nonce` | Gateway 出金簽署金鑰 | Vault | 每帳戶 nonce、deadline |

- `nonce`（`LockAuthorization`）保留欄位，鏈上不用於防重放（D13 以 `macaroonId` 為鍵）。
- **ID 映射**：對外唯一識別是 `macaroonId`（bytes32）。經 `/auth/macaroon/prepare` 簽發時，Gateway 產生 UUID，`macaroonId = keccak256(utf8(uuid))`；
  PG 以 UUID 為主鍵、`macaroonIdHash`（bytes32 hex，小寫）為唯一鍵。
- **附署者輪替**：Vault 維護有效附署者集合。新增金鑰不使舊金鑰失效；撤銷舊金鑰前必須等它簽過的憑證全部超過 `settleDeadline`，
  且由這些憑證產生的 Exit 挑戰需求已結束。撤銷後，舊金鑰附署的憑證不能再結算或用於挑戰。

## 5. 鏈上逐筆結算紀錄（D13）

```solidity
struct SettlementRecord { address user; uint96 amount; address provider; uint64 postedAt; }
mapping(bytes32 macaroonId => SettlementRecord)
```

`postSettlement(SettlementItem[] items)` 對每筆依序檢查，任一失敗只跳過該筆並發 `SettlementItemRejected(macaroonId, reason)`：

| 原因碼 | 條件 |
|--------|------|
| 1 `ALREADY_SETTLED` | 紀錄已存在 |
| 2 `MACAROON_MISMATCH` | `report.macaroonId != auth.macaroonId` |
| 3 `INVALID_AMOUNT` | `actualAmount == 0` 或 `> maxCap` |
| 4 `WRONG_CHAIN` | `auth.chainId != block.chainid` |
| 5 `INVALID_USER_SIG` | 使用者簽名不符 |
| 6 `INVALID_LOCK_ATTESTATION` | 圈存附署者不在有效集合 |
| 7 `INVALID_PROVIDER_SIG` | 供應商簽名不符 |
| 8 `DEADLINE_PASSED` | `now > E + 4h` |
| 9 `INVALID_SETTLEMENT_ATTESTATION` | 階段一缺少或不符的結算附署 |
| 10 `INSUFFICIENT_BALANCE` | 使用者鏈上餘額不足（可於期限內重送）。以帳戶餘額判斷，**不扣爭議保留額**：已附署的圈存優先於之後才出現的爭議保留 |

成功：`balance[user] −= amount`；`fee = amount × settlementFeeBps / 10000`；`balance[provider] += amount − fee`；`treasury += fee`；
寫入紀錄；`lastSettledAt[provider] = now`；發 `SettlementItemApplied(macaroonId, user, provider, amount, fee)`。

## 6. 爭議

### 6.1 開啟

`openDispute(macaroonId, reason, disputedAmount, evidenceHash)`：紀錄必須存在；`msg.sender == record.user`；
`0 < disputedAmount ≤ record.amount − 已補償額`；`now ≤ record.postedAt + 72h`；每個 `macaroonId` 只能開一次。
開啟時自使用者的**錢包**收取保證金（需先對 Vault `approve`；不動用其 Vault 餘額，因為 Vault 餘額可能已被鏈下圈存），
並對供應商保留 `disputedAmount`（保留額不可出金或 Exit；Gateway 不以保留額內的資金簽發新憑證。
保留之前已附署的圈存仍可結算扣款）。保證金退還或沒收時記入對象的 Vault 餘額。

### 6.2 結案

| 路徑 | 條件 | 退款 | 保證金 |
|------|------|------|--------|
| `autoResolve` | 證據期滿、供應商未提交證據；任何人可呼叫 | 全額 | 退還使用者 |
| `resolveDispute`（owner） | 尚未結案 | `FULL_REFUND`：等於爭議額；`PARTIAL_REFUND`：介於 0 與爭議額之間；`NO_REFUND`：必須為 0；`REFUND_AND_SLASH`：退款與罰沒皆 > 0 | `NO_REFUND` 歸供應商，其餘退還使用者 |
| `resolveByTimeout` | 供應商已提交證據，且 `now > evidenceDeadline + 7 天`；任何人可呼叫 | 0（D1） | 退還使用者 |

每筆爭議必定在 `evidencePeriod + 7 天` 內可被結案。

### 6.3 賠付來源

退款先由供應商 Vault 餘額支付，不足由 Registry 質押補足（經 `Vault.depositFor` 記給使用者），仍不足記為 `unpaid`，不 revert。
罰沒款經 `Vault.depositToTreasury` 進國庫。事件 `DisputeClosed` 帶 `paidFromBalance`、`paidFromStake`、`unpaid`。

### 6.4 雙簽（D14）

**衝突**：同一供應商對同一 `macaroonId` 的兩份有效 `UsageReport` 簽名，`actualAmount` 不同。金額相同、`reportedAt` 不同是合法重試，不算衝突。
`slashEquivocation(reportA, sigA, reportB, sigB)` 任何人可呼叫，每個（`macaroonId`、簽署者）只罰一次：罰沒質押的 10% 進國庫；
若鏈上紀錄金額等於兩者中較大者，另補償使用者差額（已有爭議者由爭議流程處理金額，不重複補償）。

## 7. 鏈下帳本（D8：PostgreSQL 權威）

每個地址一個帳戶，角色不分帳（鏈上也是同一餘額）。分桶：

| 桶 | 意義 | 是否在鏈上餘額內 |
|----|------|----------------|
| `AVAILABLE` | 可簽發、可出金 | 是 |
| `LOCKED` | 有效圈存總額 | 是 |
| `SPENT_UNPOSTED` | 已鏈下消費、尚未上鏈扣款 | 是 |
| `WITHDRAW_PENDING` | 已簽出金 proof、尚未確認使用 | 是 |
| `EARNED_UNPOSTED` | 供應商已鏈下入帳、尚未上鏈 | 否 |
| `BOND_HELD` | 爭議保證金 | 否（鏈上另記） |

另有非分桶欄位 `disputeReserved`（鏡像鏈上保留額）：可動用額 = `AVAILABLE − disputeReserved`。

**對帳式**（Indexer 連續套用到區塊 B 時）：`鏈上餘額(addr, B) = AVAILABLE + LOCKED + SPENT_UNPOSTED + WITHDRAW_PENDING`。

**分錄規則**：每個資金效果是一組分錄，帶唯一 `opKey`；同一 `opKey` 第二次套用為無動作。分錄、業務狀態與 Outbox 在同一個 PG 交易提交。
鏈上事件的 `opKey` 含 blockHash：重組後同一筆交易落在新區塊是另一個事件，舊事件先以反向分錄撤銷。
一個資料庫的帳本只對應一個 Vault 部署；重新部署必須使用新的資料庫（啟動時檢查）。

| 操作 | `opKey` | 分錄 |
|------|---------|------|
| 入金確認（含質押補償經 `depositFor` 入帳） | `deposit:{chain}:{blockHash}:{log}` | AVAILABLE +a |
| 簽發圈存 | `lock:{uuid}` | AVAILABLE −cap、LOCKED +cap |
| 回報 X | `settle:{uuid}` | LOCKED −cap、AVAILABLE +(cap−X)、SPENT_UNPOSTED +X；供應商 EARNED_UNPOSTED +(X−fee) |
| 無回報且到 `settleDeadline` | `expire:{uuid}` | LOCKED −cap、AVAILABLE +cap |
| 鏈上結算（與鏈下一致） | `posted:{chain}:{blockHash}:{log}` | 使用者 SPENT_UNPOSTED −X；供應商 EARNED_UNPOSTED −(X−fee)、AVAILABLE +(X−fee) |
| 鏈上結算（鏈下尚未回報） | 同上 | 使用者 LOCKED −cap、AVAILABLE +(cap−Y)；供應商 AVAILABLE +(Y−fee) |
| 鏈上結算金額與鏈下不同（雙簽） | 同上，另記 `conflict` | 以鏈上 Y 為準沖正鏈下 X 的差額；標記待舉證 |
| 永久無法上鏈（D22） | `void:{uuid}` | 使用者 SPENT_UNPOSTED −X、AVAILABLE +X；供應商 EARNED_UNPOSTED −(X−fee) |
| 出金 proof 簽出 | `withdraw:{id}` | AVAILABLE −a、WITHDRAW_PENDING +a |
| 出金確認 | `withdrawn:{chain}:{blockHash}:{log}` | WITHDRAW_PENDING −a |
| proof 逾期未用 | `reclaim:{id}` | WITHDRAW_PENDING −a、AVAILABLE +a |
| Exit 放款 | `exit:{chain}:{blockHash}:{log}` | AVAILABLE −a（不足時差額保留為負值並告警） |
| 爭議保證金收取（由錢包） | `bond-reserve:{chain}:{blockHash}:{log}` | BOND_HELD +b（不影響可用餘額） |
| 爭議保證金釋放 | `bond-release:{chain}:{blockHash}:{log}` | 付款人 BOND_HELD −b；收款對象 AVAILABLE +b |
| 爭議退款（由供應商餘額） | `dispute-refund:{chain}:{blockHash}:{log}` | 供應商 AVAILABLE −paid；使用者 AVAILABLE +paid（質押補足的部分以入金事件入帳） |
| 重組撤銷 | `revert:{原 opKey}` | 原分錄的反向 |

「永久無法上鏈」只在 `now > settleDeadline` 且鏈上確認沒有紀錄時成立。RPC 錯誤、交易結果未知、餘額暫時不足都不是永久失敗。
負的 `AVAILABLE` 不截為 0：帳戶標記 `deficit`，禁止簽發與出金並告警。

**Redis**：只保存餘額快照投影（帶版本，僅在版本較新時覆寫）、限流、分散式鎖、Provider 快取與 Exit 停簽標記；全部可由 PG 重建。資金判斷只讀 PG 並鎖定帳戶列。

## 8. 憑證狀態機（PG `MacaroonTicket.status`）

```
PREPARED --issue--> LOCKED --report X>0--> SETTLED --鏈上紀錄--> (onChainStatus = POSTED)
    |                  |--report 0-------> SETTLED（actual=0，不上鏈）
    |                  |--無回報且過 settleDeadline--> EXPIRED
    |                  |--鏈上自行結算 Y--> SETTLED（source=CHAIN）
    +--逾時未簽發--> CANCELLED
SETTLED --過 settleDeadline 且鏈上無紀錄--> VOID（D22 沖銷）
```

爭議不是憑證狀態：以 `Dispute` 表關聯，不影響上鏈與到期（CR-DSP-02）。
`onChainStatus`：`NONE`／`QUEUED`／`SENDING`／`POSTED`／`VOID`。被拒絕的項目回到 `QUEUED` 並記錄 `lastRejectReason`。

## 9. 結算代送（Gateway）

- 每小時觸發，一次處理多個有界批次（D19）；Exit 中帳戶的項目優先並立即送出。
- 送出前逐筆 `eth_call` 模擬；會被拒的項目隔離並記錄原因，不進批次。
- 交易狀態機：`PENDING → SENDING（已保存簽名交易、hash、nonce）→ MINED | DROPPED`。廣播後任何錯誤都保留 `SENDING`，
  由對帳以收據與 `getSettlement(macaroonId)` 判定；判明前不重組、不沖銷。因鏈上以 `macaroonId` 去重，重送同一項目不會重複扣款。
- 每筆項目以鏈上事件 `SettlementItemApplied`／`Rejected` 結案；供應商自行送鏈的項目同樣由 Indexer 識別。

## 10. Indexer 進度語意與 `/meta`

| 欄位 | 意義 |
|------|------|
| `headBlock` | RPC 最新區塊 |
| `safeBlock` | L2 `safe` 區塊；RPC 不支援時為錯誤，不降級為 `latest` |
| `scannedBlock` | 已取回 log 的最高區塊 |
| `appliedBlock` | 連續完整套用的最高區塊：其下沒有未處理或死信事件 |
| `gaps` | 死信事件數量與最低所在區塊 |
| `status` | `synced`（`appliedBlock ≥ safeBlock − 容許落後`且無缺口）／`lagging`／`degraded`（有缺口或 safe 不可用） |

有缺口時：出金與簽發對「受影響帳戶」停止（死信事件涉及的地址）；`/meta.status = degraded`。

## 11. 推演檢查

| 情境 | 結果 |
|------|------|
| 正常 | 回報 X → 鏈下消費 → 一小時內上鏈 → `posted` 分錄 → 供應商可出金 |
| Gateway 失聯 | 供應商持回報時取得的證據包；階段一可自行代送（有結算附署）；無附署者等階段二 |
| 重送 | 同一 `macaroonId` 第二次為 `ALREADY_SETTLED`，無資金效果 |
| 交易結果未知 | 批次保持 `SENDING`；對帳查鏈上紀錄；不另組新批次收款 |
| Exit 與結算競態 | 債務在 `claimableAt` 前可上鏈；`finalizeExit` 付 `min(claimable, 可用餘額)` |
| 0 元 | 鏈下全額釋放、不上鏈 |
| 無回報 | 圈存保留到 `settleDeadline` 後釋放 |
