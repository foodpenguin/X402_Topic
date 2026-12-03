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
| 委派金鑰（支出委託，§5.1） | 在擁有者簽的 `SpendingMandate` 額度內代簽 `LockAuthorization`（`user` 仍是擁有者）與 `SessionKey` | 簽出擁有者的 `WithdrawRequest`、EIP-3009 或入金授權；超過委託的單張上限、總額與期限；持有任何 Vault 角色 | 金鑰外洩：損失上限是擁有者所有有效委託的 `totalCap` 加總（合約強制）。擁有者撤銷（`revokeMandate`／`revokeMandateFor`，不需 Gateway）後，只有界線內的憑證仍可結算（§5.1） |
| 結算代送者（任何人） | 代付 gas 送出已簽名的結算項目 | 更改金額或對象 | 無特權 |
| owner（治理） | 升級、設定附署者／出金簽署者／費率／期限、暫停 `Vault.deposit()` 與出金（不含 `depositFor`，見 §3）、仲裁 | 以 `pause()` 暫停逐筆結算或 Exit（`pause()` 不影響這兩條路徑）。但 owner 仍可透過角色指派（`setAuthorizedContract`、`Registry.setVault`／`setDisputeContract`）、更換或撤銷附署者，或升級合約達到相同效果（FIX_PLAN CP-1） | 測試網為單一 EOA、無 timelock：**可即時取走資金，屬已揭露的信任假設**（D17） |

停用模組：`ROLE_PAYMENT_GATEWAY`、`ROLE_CROSS_CHAIN` 不授予（D10、D11）；只支援 USDC（D9）；只支援 EOA 簽名（D12）。
跨鏈入金（§12）不使用 `ROLE_CROSS_CHAIN`：Solver 合約對 Vault 沒有任何角色。

## 2. 參數

| 參數 | 值 | 位置 | 來源 |
|------|----|------|------|
| `MAX_MACAROON_TTL` | 3600 秒 | Vault 常數 | 既有 |
| `REPORT_GRACE` | 900 秒 | Gateway 設定 `REPORT_GRACE_SECONDS` | 本規格 |
| `SETTLEMENT_GRACE` | 2 小時 | Vault 常數 | D4 |
| `SELF_SETTLE_WINDOW` | 2 小時 | Vault 常數 | 本規格（D14 的「之後」需有終點） |
| `REVOKE_GRACE` | 10 分鐘 | Vault 常數 | 支出委託（§5.1）：涵蓋 Gateway 讀到撤銷的延遲與時鐘誤差 |
| `MAX_MANDATE_DURATION` | 30 天 | Vault 常數 | 支出委託（§5.1）：登記時 `expiresAt ≤ now + 30 天` |
| `MAX_SETTLEMENT_FEE_BPS` | 1000 | Vault 常數 | F16 |
| `settlementFeeBps` | 預設 0 | Vault 參數（owner） | F16 |
| `DISPUTE_WINDOW` | 72 小時，自 `postedAt` | Dispute 常數 | D3 |
| `evidencePeriod` | 1～7 天，預設 2 天（Base Sepolia 測試網部署為 1 天） | Dispute 參數 | 既有 |
| `ARBITRATION_PERIOD` | 7 天，自證據期結束 | Dispute 常數 | D5 |
| 爭議保證金 | `max(100000, disputedAmount / 10)`（整數除法，最小單位） | Dispute | D2 |
| `EQUIVOCATION_SLASH_BPS` | 1000（質押的 10%，另受 `maxSlashBps` 限制） | Dispute 常數 | D14 |
| `challengePeriod` | 12 小時～7 天，且必須 > `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | ExitManager | D4、F19 |
| 解質押冷卻 | 7 天，且須晚於 `lastSettledAt + DISPUTE_WINDOW`，沒有進行中的爭議與延後中的雙簽質押補償（§6.4） | Registry | F18 |
| 供應商曝險上限 | `質押 × PROVIDER_EXPOSURE_MULTIPLIER`（預設 10） | Gateway 設定 | D6 |

金額一律為 USDC 最小單位（6 位小數）的整數；API 以字串傳遞。

部署參數（FIX_PLAN CP-9）：`Deploy.s.sol` 的預設值與本表一致（`MIN_STAKE` 100 USDC、`MAX_SLASH_BPS` 5000、`evidencePeriod` 2 天、
`challengePeriod` 12 小時、`settlementFeeBps` 0），只在本機（31337）與測試網（84532、11155111）使用；其他 chainId 必須以環境變數明確指定每個參數，
否則部署失敗。Base Sepolia 測試網的實際值由 `Backend/scripts/testnet/deploy.js` 設定：`MIN_STAKE` 10 USDC、`evidencePeriod` 1 天（合約下限）、
`challengePeriod` 12 小時、`settlementFeeBps` 0；以 `foundry/deployments/84532.json` 讀回的值為準。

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
不需要挑戰：到領取時它們不是已上鏈扣款，就是債務已消滅。使用者一次 Exit 即可領走扣除已結算債務後的全部餘額。
`requestExit(amount)` 的 `amount` 不得超過當下可用餘額。
**挑戰**只適用於結算期限不早於 `claimableAt` 的圈存（`expiresAt + 4h ≥ claimableAt`），也就是領取當下債務仍可能未結算者；
正常情況下只會出現在 Gateway 於使用者發起 Exit 很久之後仍簽發憑證時（Gateway 在 Exit 進行中與 Indexer 停滯時都停止簽發）。
結算期限較早的圈存不可用來挑戰（否則只會多扣使用者）。

**委派簽名憑證的挑戰（支出委託，§5.1）**：委派金鑰簽的憑證同樣可以挑戰，規則與擁有者簽的相同，另受委託約束。
依本節前面所述，Exit 前簽發的憑證本來就會在可領取前結算或消滅；這條路徑只處理 Exit 之後仍被簽發的情況（例如 Indexer 落後），不是主要的防線。

- 資料來源：ExitManager 以 Vault 的單一 view `delegatedChallengeView(auth, userSig)` 一次取得全部資料（每筆只有一次跨合約呼叫）。
  簽名者不是這個帳戶登記的委派金鑰時，與簽名無效相同（`Exit__InvalidUserSignature`）。
- 靜態檢查（不依賴區塊時間，結果不會隨時間改變）不過就 revert（`Exit__MandateRejected`，reason 11 擁有者不符、12 超過單張上限、16 憑證期限落在委託期間之外）。
  挑戰時**不要求** `block.timestamp ≥ validAfter`（13）：之後結算時可能成立。
- 保留額：委派簽名的挑戰與擁有者簽的一樣**保留全額 `maxCap`**，不受委託 `totalCap` 限制，也沒有逐份委託的額度記帳（審計 20261203 第 2、3 項：
  曾採用的逐份委託額度上限，會讓被略過的憑證少保留；而以「額度用完」提早釋放，擁有者可在綁定供應商持有的本人簽名憑證之後，自己用完陷阱委託的額度把它釋放）。
- **略過、不 revert、不標記為已挑戰**：只有兩種情形，委託已撤銷而且這張憑證超出撤銷界線（之後必定結算不了，原因碼 14），或委託額度已用完（`mandateSpent ≥ totalCap`，再也結算不了任何憑證），
  都不計入保留額，並發出 `MandateChallengeSkipped(account, exitId, macaroonId, mandateHash, why)`（`why`：1 超出撤銷界線、3 額度已用完；2 為已停用的舊額度上限略過，不再發出）。
  先送的挑戰不會讓後送的整批失敗。被略過的憑證沒有被標記為已挑戰，之後仍可用**擁有者本人的簽名**挑戰同一張憑證。
- 可釋放的條件（`releaseChallenges`，任何人可呼叫）：原本的「已結算、已過結算期限」，另加一項：委託已撤銷而且這張憑證超出撤銷界線
  （`settleDeadline > revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`，由挑戰記錄的 `settleDeadline` 換算，不另存 `expiresAt`；
  可靠的前提是挑戰時已檢查 16），由 Vault 的 `mandateReleasable(mandateHash, settleDeadline)` 提供。撤銷界線只依撤銷時刻，擁有者無法事後移動。
  **額度用完不提早釋放**：額度可被擁有者自己用完，不能作為釋放條件。
- **多保留的代價（如實）**：保留的金額是 `maxCap`，憑證的實際金額可能較小；被保留的部分只是暫時不能領取，沒有損失。
- **入侵情境的凍結上限**：附署金鑰與委派金鑰同時被入侵時，入侵者可以簽出到期日很遠的憑證來挑戰，灌入的挑戰合計可保留到整筆 Exit 金額（不受 `totalCap` 限制），
  直到各憑證的結算期限，或擁有者撤銷委託為止。撤銷之後，超出界線的挑戰立即可釋放；界線內的挑戰最晚在撤銷後約 5 小時 10 分（`MAX_MACAROON_TTL + REVOKE_GRACE + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW`）到期。
  只造成延遲、不造成損失；前提是擁有者能在 Gateway 停機時撤銷（`revokeMandate`、`scripts/revoke-mandate.js`，§5.1）。
- Gateway 在擁有者有 Exit 進行中時停止一切簽發（含委託憑證）。

每筆被挑戰的圈存記錄其上限 `cap` 與結算期限（事件 `ExitChallengeRecorded`），累加為 `outstanding`（仍有效的挑戰總額）。
挑戰不直接扣減申報額（FIX_PLAN C-1：舊版同時扣減申報額與可用餘額，部分 Exit 被扣兩次）。
被挑戰的圈存在鏈上結算後（債務已自餘額扣款），或過了結算期限仍未結算（債務消滅），任何人可呼叫
`releaseChallenges(account, ids)` 把它自 `outstanding` 移除（事件 `ChallengeReleased`；C-2：舊版的已挑戰總額只增不減，
被挑戰的圈存在領取前結算後仍被扣除）。仍可能結算者不能釋放（略過，不 revert）。每次最多 500 筆。

`finalizeExit` 支付 `payout = min(amount, free)`，其中 `free = 可用餘額 > outstanding ? 可用餘額 − outstanding : 0`（飽和減法：
被挑戰的上限可能大於當下餘額，例如其他結算先扣了餘額；直接相減會 revert 而讓 Exit 無法領取）。`payout = 0` 時 revert。
`finalizeExitWithRelease(ids)` 先釋放再領取，一筆交易完成。仍有效的被挑戰上限留在 Vault（之後可再出金或 Exit 取回）。
`claimable` 欄位與 `ExitChallenged.remainingClaimable` 為 `amount − outstanding`（下限 0），僅供顯示；實際放款另受領取當下的可用餘額限制。
領取不做迴圈，gas 與被挑戰的筆數無關。
Indexer 停滯（進度超過 `INDEXER_STALE_MS` 未更新或最近一輪失敗）時，Gateway 停止所有簽發與出金。
結算與 Exit 都不受 pause 影響（D16）。
Vault 的 `pause()` 只擋 `deposit()` 與四個出金函式（`userWithdraw`／`providerWithdraw` 及其 `*For` 代送版本）。
`depositFor` 刻意不受 pause 影響（爭議結案時 Registry 經它把質押補償記給使用者，不能被暫停阻擋），而它是無須許可的：
任何人都能在暫停期間經 `depositFor` 替任一帳戶入金，`DepositRouter`（Gasless 入金、同鏈 Zap，§13、§14）與跨鏈的 `Solver`（§12）也都經由它入帳，
所以這些入金在暫停期間照常完成。`depositToTreasury` 同樣不受 pause 影響。暫停期間入帳的款項要等恢復後才能出金，或走 Exit 取回。

## 4. 簽名

共用 domain A：`{ name: "X402", version: "1", chainId, verifyingContract: Vault }`。
出金 domain B：`{ name: "X402Vault", version: "1", chainId, verifyingContract: Vault }`。
所有簽名為 65-byte、low-s、`v ∈ {27, 28}` 的 ECDSA；後端入口接受 64-byte（EIP-2098）但一律展開後才驗證與保存。

| 型別（domain） | 欄位 | 簽署者 | 驗證者 | 防重放 |
|---------------|------|--------|--------|--------|
| `LockAuthorization`（A） | `address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce` | 使用者，或擁有者登記的委派金鑰（§5.1；`user` 仍是擁有者）；Gateway 附署金鑰對**同一 digest** 簽名（圈存附署） | 後端、Vault、ExitManager、供應商 | `macaroonId` 鏈上逐筆紀錄；`expiresAt`；domain |
| `UsageReport`（A） | `bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt` | 供應商 | 後端、Vault、Dispute | 同上 |
| `SettlementAttestation`（A） | `bytes32 macaroonId, uint256 actualAmount` | Gateway 附署金鑰（結算附署） | Vault（階段一） | 同上 |
| `AuthQuery`（A） | `address account, string macaroonId, uint256 timestamp`（`macaroonId` 為請求路徑上的 ID 字串；整批匯出為 `"*"`） | 帳戶持有人 | 後端 | 時間窗 |
| `WithdrawRequest`（A） | `address account, uint256 amount, uint256 timestamp` | 帳戶持有人 | 後端；代送出金（`Vault.userWithdrawFor`／`providerWithdrawFor`）時 Vault 也驗證（代送同意，§13.3） | 後端：時間窗＋digest 一次性；Vault：簽名時間在 2 小時內、不晚於區塊時間 300 秒以上，每個 digest 只能用一次（`isRelayConsentUsed`） |
| `WithdrawProof`（B） | `address account, uint256 amount, address token, uint256 deadline, uint256 nonce` | Gateway 出金簽署金鑰 | Vault | 每帳戶 nonce、deadline |
| `SpendingMandate`（A） | `address owner, address delegate, uint256 maxPerLock, uint256 totalCap, uint64 validAfter, uint64 expiresAt, uint64 registerBy, bytes32 salt` | 擁有者 | Vault（登記） | `mandateHash`（含 domain 的完整 digest）鏈上去重；`registerBy` |
| `DelegateAcceptance`（A） | `bytes32 mandateHash` | 委派金鑰（proof of possession） | Vault（登記） | 同上；一把委派金鑰只能登記一次 |
| `RevokeMandate`（A） | `SpendingMandate mandate`（巢狀結構，錢包會顯示委託內容） | 擁有者 | Vault（`revokeMandateFor`） | `revokedAt` 只寫第一次 |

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

`postSettlement(SettlementItem[] items)` 對每筆依序檢查，任一失敗只跳過該筆並發 `SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason)`（`user` 取自該筆的 `auth.user`）：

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
| 11 `MANDATE_OWNER_MISMATCH` | 委派簽名：登記的委託 `owner` 不是 `auth.user`（**永久**） |
| 12 `MANDATE_CAP_PER_LOCK` | 委派簽名：`auth.maxCap > maxPerLock`（**永久**） |
| 13 `MANDATE_NOT_YET_VALID` | 委派簽名：`block.timestamp < validAfter`（**暫時**：區塊時間追上就成立，可在 `settleDeadline` 前重送） |
| 14 `MANDATE_REVOKED_BOUND` | 委派簽名：委託已撤銷，且 `auth.expiresAt > revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE`（**永久**） |
| 15 `MANDATE_TOTAL_EXCEEDED` | 委派簽名：`amount > totalCap − mandateSpent`（**永久**：已用額度只增不減） |
| 16 `MANDATE_TIME_BOUND` | 委派簽名：憑證有效期落在委託期間之外，即不滿足 `auth.expiresAt > validAfter` 且 `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL`（**永久**） |

原因碼 11～16 只出現在委派簽名的項目（§5.1）；同一項目同時違反多個條件時，依 §5.1 的順序回傳第一個。**永久**表示重送也不會成功，呼叫端（Gateway 的 `settlementPoster`、供應商 SDK）
應告警並排除出批次、不再重試，到期以 D22 處理；**暫時**（只有 13）與 10 一樣保留到 `settleDeadline`。
這份表在三處維護，必須一致：合約 `Vault.sol`、Gateway 的 `src/chain/abis.js`、供應商 SDK 的 `REJECT_REASONS`／`FINAL_REASONS`（`sdk/provider/settle.js`；`FINAL_REASONS` 含永久的名稱、不含 13）。

成功：`balance[user] −= amount`；`fee = amount × settlementFeeBps / 10000`；`balance[provider] += amount − fee`；`treasury += fee`；
寫入紀錄；`lastSettledAt[provider] = now`；發 `SettlementItemApplied(macaroonId, user, provider, amount, fee)`。

### 5.1 支出委託與委派簽名

> 設計背景與審查紀錄見 `AGENT_MANDATE_PLAN_2026-12.md`；這裡只記規則。合約在 `foundry/src/Vault.sol`，型別在 `X402Types.sol`，鏈下純函式在 `Backend/sdk/common/mandate.js` 與 `types.js`。

擁有者簽一份 `SpendingMandate`，授權一把**委派金鑰**在額度內代簽 `LockAuthorization`（`user` 仍是擁有者）。Vault 在鏈上強制單張上限、總額、期限與撤銷。
Gateway 另以擁有者簽名的政策（`AgentPolicy`，使用自己的 domain，**只在 Gateway 與代理服務執行，合約不驗證**）限制供應商允許清單與簽發頻率。
委派金鑰不持有任何 Vault 角色（D10 不變），只支援 EOA（D12）；只有外部錢包可以簽委託與政策（Email 錢包不行，這只對誠實的主控台有效）。

**登記** `registerMandate(m, ownerSig, delegateSig)`：任何人可代送。受 `whenNotPaused` 限制（登記是新增一項支出授權，不是資金進出；撤銷與結算不受 pause 影響，D16）。依序檢查：

1. 已登記（`mandates[h].owner ≠ 0`）：直接成功返回，不寫狀態、不驗簽（`h` 相同即內容完全相同）。必須在「已撤銷」之前，冪等才成立：已登記又已撤銷的重送也成功，實際狀態看 `MandateRegistered` 與 `MandateRevoked`。
2. 已撤銷（`revokedAt[h] ≠ 0`）：revert。
3. 簽名：擁有者簽 `SpendingMandate`，委派金鑰對 `mandateHash` 簽 `DelegateAcceptance`。沒有委派金鑰就簽不出，所以搶不到別人的委派地址。
4. 欄位：`owner`、`delegate` 非 0 且不同；`maxPerLock`、`totalCap` 非 0、不超過 `uint96` 最大值、`maxPerLock ≤ totalCap`。
5. 時間：`now ≤ registerBy`、`validAfter < expiresAt`、`now < expiresAt`、`expiresAt ≤ now + MAX_MANDATE_DURATION`（`validAfter` 不限制過去）。
6. 一把委派金鑰只能登記一次（撤銷或過期也不能再用）。

成功時寫入委託並發 `MandateRegistered`（帶完整欄位，讓任何人能重算雜湊）；兩份簽名不在事件內，留在登記交易的 calldata。

**結算**（`postSettlement` 的委託分支）：還原出的簽名者等於 `auth.user`：原流程完全不變。否則查 `delegateMandate[簽名者]`：查不到回 5（與沒有委託時相同）；
查到委託 `m` 就依下表順序**只比較、不寫入**，第一個不符的就是回傳的原因碼；其餘檢查（圈存附署、供應商簽名、階段一的結算附署、餘額）照舊。

| 順序 | 檢查 | 不符時的原因碼 |
|---|---|---|
| 1 | `m.owner == auth.user` | 11 |
| 2 | `auth.maxCap ≤ m.maxPerLock` | 12 |
| 3 | `auth.expiresAt > m.validAfter` 且 `auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` | 16 |
| 4 | 已撤銷時，`auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` | 14 |
| 5 | `amount ≤ m.totalCap − mandateSpent[h]` | 15 |
| 6 | `block.timestamp ≥ m.validAfter` | 13 |

永久原因排在暫時原因之前（同時違反 15 與 13 的項目，重送也不會成功，回報永久的那個）；16 不併入 13，因為它永遠不會成立。算術一律寫成不會溢位或下溢的比較（例如 `amount > total − spent`）。
在**實際入帳的同一處**才寫入 `mandateSpent[h] += amount`（毛額，含手續費）：任何失敗都不累計額度，`INSUFFICIENT_BALANCE` 重送也不會重複累計。
先發 `DelegatedSettlementApplied(macaroonId, mandateHash, owner, amount, spentAfter)`，再發 `SettlementItemApplied`；每筆 `amount > 0`，所以同一份委託的 `spentAfter` 嚴格遞增。
不變量：`mandateSpent[h]` 等於這份委託所有 `DelegatedSettlementApplied.amount` 的總和。鏈下歸類原因用 `sdk/common/mandate.js` 的 `classifyDelegated`（與合約以跨語言向量對照）。

**撤銷**：`revokeMandate(m)`（`msg.sender == m.owner`）與 `revokeMandateFor(m, ownerSig)`（任何人憑擁有者對 `RevokeMandate` 的簽名代送，**不需要 Gateway，也不需要擁有者有 ETH**；
參考實作 `Backend/scripts/revoke-mandate.js`，只依賴 RPC 與 Vault 地址）。已登記或尚未登記的委託都能撤銷（`revokedAt` 是獨立的 mapping，只寫第一次）；撤銷不受 pause 影響（D16）；
已撤銷的雜湊不能再登記，所以擁有者簽了卻不想用的委託可以事先作廢。發 `MandateRevoked(mandateHash, owner, revokedAt)`。

**界線與空窗**：Gateway 在撤銷交易上鏈後不再附署新的委託憑證；鏈上保證的界線是 `auth.expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE` 的憑證仍可結算，最晚到 `revokedAt + 5 小時 + REVOKE_GRACE`。
合約看不到簽發時間，只看 `expiresAt`：附署金鑰與委派金鑰同時被入侵時，撤銷之後仍可能簽出到期日落在界線內的憑證，金額以剩餘總額為上限。
委託**自然到期**後有同樣的窗口：`auth.expiresAt ≤ m.expiresAt + MAX_MACAROON_TTL` 的憑證仍可結算。擁有者把 Gateway 上政策的允許清單改成空白（不需要 gas、立即生效）是第一道緊急停用，鏈上撤銷是第二道。
已用額度不回沖：爭議退款與雙簽補償回到擁有者的帳戶，但委託額度不會恢復。

**供應商的風險（如實）**：委派簽名的憑證在 Gateway 失常或被入侵時，可能因委託已撤銷、已到期或額度被其他憑證用完而無法結算（原因碼 11～16）；損失依 D22 由供應商承擔。
誠實的 Gateway 以額度占用（`used + open + maxCap ≤ totalCap`）避免這種情況。供應商 SDK 的 `checkOnChain` 讀委託、撤銷與已用額度，規則與合約一致（含原因碼分類），
但**只是輔助判斷**：額度在驗證之後可能被其他憑證用完，委託也可能在驗證之後才被撤銷；真正的保證是 Gateway 的附署。Exit 挑戰：委派簽名的挑戰與本人簽的一樣保留全額 `maxCap`；只有確定結算不了的（委託已撤銷且超出撤銷界線、額度已用完）才被略過，被略過的憑證之後仍可用擁有者本人的簽名挑戰（§3）。
供應商側的結算證據（`SettlementItem` 與離線提交資料）**格式不變**：Gateway 停機時，供應商可以自行結算委託憑證，Vault 從鏈上狀態解析委託，不需要額外資料。

**信任範圍（要揭露）**：委派金鑰由代理服務以信封加密保管，可以被行程讀出，也可以被主機入侵者取走；委派金鑰的有效期是整份委託（最長 30 天）。
在目前的單機部署下，「Gateway 與代理服務同時被入侵」等於一台主機被入侵：允許清單與政策只擋得住「只有代理服務被入侵」的情況；主機被入侵時，擁有者唯一的保證是合約強制的 `totalCap`、單張上限與期限，
最壞損失是擁有者所有有效委託的 `totalCap` 加總。委託只涵蓋 `settle402-batch` 的 `LockAuthorization`：`exact`（§18）的款項來自擁有者錢包，委派金鑰簽不出擁有者的 EIP-3009，也不受 `totalCap` 限制。
撤銷、Exit 與爭議都是擁有者自己送的交易（Gateway 代送在 Gateway 停機時不能用），所以擁有者需要少量 ETH 或第三方代送；爭議另需錢包裡的 USDC 作保證金（§6.1）。

**一份委託只由一個 Gateway 帳本簽發。** 額度占用（`open`）是 Gateway 帳本的記帳，沒有跨帳本的協調；同一份委託交給兩個 Gateway 簽發，兩邊的占用互相看不到，只剩鏈上的 `totalCap` 擋得住。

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

**仲裁指引（委派簽名的憑證，§5.1）**：一張憑證只要通過了 Vault 的委託檢查並完成結算，就視為擁有者授權（包括撤銷後落在 `REVOKE_GRACE` 與界線內的憑證）。
「代理未經擁有者授權」不構成退款理由；仲裁者不判斷代理是否被授權，只判斷服務有沒有交付與金額是否合理（受前述證據限制：協議看不到服務內容）。
理由：合約看不到簽發時間，Gateway 的簽發紀錄只是營運方的單方說法，不能作為仲裁的客觀依據。撤銷後的窗口風險已在 §5.1 揭露，並以 `totalCap` 為上限。
這是對仲裁者的指引，`Dispute.sol` 不變。委託模式下擁有者沒有逐張簽名：爭議的主要證據是供應商簽的 Receipt，加上委託（擁有者與委派金鑰的簽名）與其登記交易（§15.1 的證據包 v2）。

`REFUND_AND_SLASH` 的罰沒額截到「以質押補足退款之後」的質押乘以 `maxSlashBps` 的上限，不 revert（FIX_PLAN C-6，決策 D-i）；
供應商已下架（未註冊）時罰沒 0。實際罰沒額寫入 `DisputeInfo.slashAmount` 並由 `DisputeClosed` 發出。
仲裁者可先以唯讀的 `previewResolution(disputeId, refund, slash)` 查看實際的支付來源與罰沒額。

結案的順序（所有路徑相同）：先釋放這筆爭議自己的保留額，再支付退款（來源見 §6.3），接著支付該憑證已證明的雙簽補償（§6.4，同一筆交易；審計 20261203 第 5 項：
否則同一筆交易接著解除質押時，延後的補償會落空），最後罰沒與保證金去向。`previewResolution` 以相同的順序計算。

### 6.3 賠付來源

退款先由供應商 Vault **可用餘額**支付（餘額減去對其他爭議的保留額；審計 20261203 第 4 項：其他爭議的保留額要留給那些爭議），
不足由 Registry 質押補足（經 `Vault.depositFor` 記給使用者），仍不足記為 `unpaid`，不 revert。`Vault.executeDisputeRefund` 只動用可用餘額；
`Dispute` 結案時先釋放本筆爭議自己的保留額再呼叫它。罰沒款經 `Vault.depositToTreasury` 進國庫。事件 `DisputeClosed` 帶 `paidFromBalance`、`paidFromStake`、`unpaid`。

**殘餘風險（爭議保留額）**：結算以帳戶餘額判斷、不扣保留額（已附署的圈存優先）。被爭議的供應商若事先對自己控制的地址維持一張已附署的圈存，
可在被爭議後以結算把保留的餘額移走；退款改由質押補足，超過質押的部分記為 `unpaid`。這與供應商在被爭議前先行出金屬同一類風險，
由質押與曝險上限（D6）界定；收入延遲提領列為後續工作。

**殘餘風險（質押是所有使用者共用的賠付池；審計 20261203 第 6 項，已接受並揭露）**：Registry 質押與供應商的 Vault 餘額是這個供應商對**所有使用者**的爭議共用的賠付來源。
供應商可以用自己控制的分身地址（付款人）對自己做一筆洗錢式的結算，再以該分身開爭議、自己保持沉默，證據期滿後 `autoResolve` 先動用可用餘額、再從質押付給分身，
把其他使用者的爭議所依賴的兜底質押轉到自己手上。雙簽補償動用質押已加條件（§6.4，審計 20261203 第 1 項），但**爭議退款動用質押沒有**同類條件：
若加上，兩筆互相沉默的爭議會彼此鎖死，爭議無法結案。因此這項風險的界線是 Gateway 在鏈下的曝險上限（D6：`質押 × PROVIDER_EXPOSURE_MULTIPLIER`），**不是鏈上的保證**。
同一條路徑（使用者等於供應商，或其分身自己結算）另有一條線索：可能被用來繞過 7 天的解除質押冷卻，把質押轉出。這兩點都只有 Gateway 的曝險與風控、以及鏈下監看可以界定；目前沒有針對這條路徑的鏈上防護。

### 6.4 雙簽（D14）

**衝突**：同一供應商對同一 `macaroonId` 的兩份有效 `UsageReport` 簽名，`actualAmount` 不同。金額相同、`reportedAt` 不同是合法重試，不算衝突。
罰沒與補償分開處理（FIX_PLAN C-3、C-4、CP-5、CP-6）：

- `slashEquivocation(reportA, sigA, reportB, sigB)` 任何人可呼叫，驗證兩份簽名出自同一簽署者後：
  - 記錄已證明的較低金額（`provenLower`，以（`macaroonId`、簽署者）為鍵；多次舉證取最小值）。
  - 罰沒每個（`macaroonId`、簽署者）只做一次：質押的 10%（不超過 `maxSlashBps`）進國庫；實際罰沒額為 0（例如尚未付清的應補不小於質押）時不算，之後再舉證仍會罰沒（審計 20261203 第 13 項）。簽署者未註冊或已解質押時不罰沒，仍記錄較低金額。
    重複舉證不 revert，只更新較低金額並嘗試補償。
  - 以「不 revert」的方式嘗試補償：憑證尚未上鏈、有進行中的爭議或應補為 0 時略過，不影響罰沒。
    **先補償、再罰沒**（與 §6.2 的 `_close` 相同）：罰沒以「質押 − 這筆憑證尚未付清的應補」計算其 10%（再受 `maxSlashBps` 限制），受害的使用者優先於國庫。
    憑證尚未上鏈時無從補償，罰沒當下完成，之後的補償由供應商的 Vault 餘額與剩下的質押支付（質押的部分受下列條件限制）。
- `claimEquivocationCompensation(macaroonId)` 任何人可呼叫（款項付給該筆結算的使用者）：需要該憑證已上鏈結算、結算的供應商就是已證明雙簽的簽署者，
  且沒有進行中的爭議（爭議結案後再領）。
- 應補 = `record.amount − provenLower − 爭議已退款 − 已補償`（下限 0），大於 0 才付款。計算先比較再相加，避免供應商自簽天文數字的回報造成溢位而讓爭議無法結案（審計 20261203 第 10 項）。
  支付順序：供應商 Vault 可用餘額（扣除其他爭議的保留額，立即支付）→ 質押（已註冊才有，**且須符合下列條件**）→ 不足的部分之後可再領（事件 `EquivocationCompensated`）。
  這次付不出任何金額時回傳 0，不 revert。
- **質押部分的支付條件**（審計 20261203 第 1 項）：供應商沒有進行中的爭議，且距離它最後一筆結算（`getLastSettledAt`）已超過 `DISPUTE_WINDOW`（72 小時），與 `Registry.completeUnstake` 相同。
  理由：質押是所有使用者爭議的共同兜底，不能讓供應商以分身做假結算、再自報雙簽，在其他使用者還能開爭議時把質押轉走（§6.3）。
  代價：真正的受害者要等到條件成立才拿到質押支付的部分；供應商持續結算就持續延後（餘額部分不受影響）。
  條件與 `completeUnstake` 的爭議條件相同，理論上兩者在同一個區塊同時成立時，供應商可能搶先解除質押；實際上解除質押另需 `initiateUnstake` 後 7 天冷卻，
  冷卻開始後誠實的 Gateway 不再為該供應商簽發新憑證，最後一筆結算最晚在冷卻開始後約 5 小時（`MAX_MACAROON_TTL` 1 小時 ＋ `SETTLEMENT_GRACE` 2 小時 ＋ `SELF_SETTLE_WINDOW` 2 小時），
  所以質押補償可領取的時間比可解除質押早至少約 3.8 天。Gateway 被入侵時這個時間差不成立，所以合約另外記錄延後中的筆數：
  質押部分因條件未成立而延後時記一筆（事件 `StakeCompensationDeferred`），之後以質押支付過、或應補變成 0 時清除；
  `Registry.completeUnstake` 要求這個筆數為 0（`Registry__PendingCompensation`），任何人（包括供應商自己）呼叫 `claimEquivocationCompensation` 即可清除。
  記錄只在有人觸發補償（舉證、領取或爭議結案）時寫入：憑證在舉證之後才上鏈的情況，要有人在上鏈後的 72 小時內呼叫一次 `claimEquivocationCompensation`。
- 爭議結案時（`_close`，同一筆交易）也會支付該憑證已證明的雙簽補償，遵守同樣的條件；所以舉證在先、爭議在後時，補償不會因為供應商接著解除質押而落空（審計 20261203 第 5 項）。
- 與爭議的關係：`openDispute` 的可爭議額為 `record.amount − 已補償`，爭議本身仍可退到全額；雙簽補償不超過
  `max(0, record.amount − provenLower − 爭議已退款)`；使用者由爭議退款與雙簽補償取回的總額不超過 `record.amount`。
  不對爭議退款另設 `record.amount − provenLower` 的上限（那會限制正當的全額退款）。
- 舉證可以在憑證上鏈前提交（C-3）：罰沒當下完成；供應商之後以較大的金額自行送鏈時，任何人呼叫 `claimEquivocationCompensation` 即可補償（質押的部分仍受上述條件限制）。
- 已知行為：補償與爭議共用 `record.amount − 已補償` 的額度。第三方先呼叫 `claimEquivocationCompensation` 時，使用者以原金額開爭議會因超過可爭議額而 revert，
  改以較低的金額重開即可，不會損失款項。重複舉證會再發出一次 `EquivocationSlashed`（罰沒 0），只增加稽核紀錄。

**升級限制（主網 UUPS）**：2026-10 版的 Exit 釋放（§3）與雙簽補償是以新部署為前提（測試網依 D21 重新部署）。若在主網以原地升級套用，
升級當下進行中的 Exit 的舊挑戰不在 `outstanding` 內、已結案爭議的退款不在「爭議已退款」內，必須先完成資料遷移或加上保護，
或確認升級時沒有進行中的 Exit 與相關的已結案爭議。

**質押遞減（N-12）**：被罰沒到低於 `MIN_STAKE` 的供應商會被下架（`isActive = false`），Gateway 不再對它簽發新憑證；
它仍可收取已完成工作的款項（已簽發、已附署的憑證照常結算），這是設計目標。每次罰沒以當下質押的 10% 計算，
因此重複雙簽的懲罰隨質押遞減；下架與曝險上限（D6）界定此風險。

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

**Redis**：只保存三類資料（鍵與 Lua 腳本見 [Redis_key_struct.txt](./Redis_key_struct.txt)）：帳戶餘額快照投影（帶版本，僅在版本較新時覆寫）、
限流計數，以及出金告警的滑動窗（`alert:withdraw-window`，只用於告警、不阻擋出金；Redis 不可用時退回行程內計算）。
快照可由 PG 重建；限流與告警窗遺失只會重新計數，不影響資金。資金判斷只讀 PG 並鎖定帳戶列。
Redis 不保存分散式鎖、Provider 快取或 Exit 停簽標記：並行控制用 PG 的列鎖與 advisory lock，Exit 進行中停止簽發由 PG 的 `ExitRequest` 判斷（`EXIT_IN_PROGRESS`）。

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
- 交易的重送、加價、放棄與「被取代」的判定依 §17（與供應商 SDK、Gasless 代送共用同一套規則）。

## 10. Indexer 進度語意與 `/meta`

| 欄位 | 意義 |
|------|------|
| `headBlock` | RPC 最新區塊 |
| `safeBlock` | L2 `safe` 區塊；RPC 不支援時為錯誤，不降級為 `latest` |
| `scannedBlock` | 已取回 log 的最高區塊 |
| `appliedBlock` | 連續完整套用的最高區塊：其下沒有未處理或死信事件 |
| `gaps` | 死信事件數量與最低所在區塊 |
| `status` | `synced`（`appliedBlock ≥ safeBlock − 容許落後`且無缺口）／`lagging`（落後超過容許值，或進度久未更新）／`degraded`（有缺口、safe 不可用或 Indexer 回報錯誤）／`unknown`（Indexer 尚未寫入任何進度） |

有缺口時：出金與簽發對「受影響帳戶」停止（死信事件涉及的地址）；`/meta.status = degraded`。

**RPC 端點與掃描的一致性**（2026-11-19；`src/chain/index.js`、`src/chain/scanEndpoints.js`）：可設定備援端點
（`RPC_URL_FALLBACKS`；來源鏈為 `CROSSCHAIN_SOURCE_<chainId>_RPC_URL_FALLBACKS`）。用途分開：

- 送交易與一切資金判斷：固定用主要端點（`RPC_URL`）的單一 provider。交易池與 pending nonce 是節點各自的，送出流程（§17）依「同一個節點的一致視角」設計。
- 區塊掃描（Indexer、跨鏈監看 `cctpWatcher`）：**每一輪固定用同一個端點**。一輪內的 finality（`safe`）、重組檢查、`getLogs`、區塊標頭都問同一個節點，
  所以範圍上限不會超過該節點自己回報的 `safe`（來源鏈為 `head − 確認數`），節點不會被要求回答它還沒有的區塊。
  該端點在一輪中出 RPC 錯誤（逾時、節流、額度用盡、回傳 null 區塊）就冷卻 `RPC_SCAN_COOLDOWN_MS`（預設 60 秒），下一輪改用下一個端點；冷卻結束回到主要端點。
  兩次讀取之間的重組（log 與區塊標頭的 blockHash 不一致）不冷卻端點，只放棄本輪重掃。
- 為什麼不用 ethers 的 `FallbackProvider`（2026-11-18 曾採用）：它逐請求挑節點，主要端點卡住時 `getLogs` 可能由落後的節點回答，
  落後節點對它還沒有的區塊回傳空陣列（不是錯誤），而 blockHash 核對只檢查有 log 的區塊，事件會被略過而進度照常推進。
- 換到落後的端點時 `safeBlock` 可能倒退；已掃描的高度不會回退，Indexer 等該節點追上（或冷卻結束回到主要端點）。
- 殘餘風險：節點宣稱已有某區塊、卻回傳不完整的 logs（節點本身的錯誤），不在此機制的處理範圍；目標鏈的漏記由三方對帳的 `ReconciliationHold` 事後擋下「帳本高於鏈上」的帳戶，
  來源鏈的漏記沒有對帳兜底，使用者可以交易雜湊登記入金（`POST /crosschain/deposits`）。

## 11. 推演檢查

| 情境 | 結果 |
|------|------|
| 正常 | 回報 X → 鏈下消費 → 一小時內上鏈 → `posted` 分錄 → 供應商可出金 |
| Gateway 失聯 | 供應商持回報時取得的證據包；階段一可自行代送（有結算附署）；無附署者等階段二 |
| 重送 | 同一 `macaroonId` 第二次為 `ALREADY_SETTLED`，無資金效果 |
| 交易結果未知 | 批次保持 `SENDING`；對帳查鏈上紀錄；不另組新批次收款 |
| Exit 與結算競態 | 債務在 `claimableAt` 前可上鏈；`finalizeExit` 付 `min(amount, 可用餘額 − 仍有效的挑戰)`（飽和減法），一般情況沒有挑戰；被挑戰的圈存結算或過期後可釋放 |
| 0 元 | 鏈下全額釋放、不上鏈 |
| 無回報 | 圈存保留到 `settleDeadline` 後釋放 |
| 委派簽名的憑證，委託已撤銷或額度被用完 | 該筆被拒（14、15，永久）；不累計額度，不影響其他項目；供應商依 D22 承擔（§5.1） |
| 委派簽名的憑證，`validAfter` 尚未到 | 被拒（13，暫時）；`settleDeadline` 前重送，區塊時間追上就成立 |
| 委派金鑰外洩 | 損失上限是擁有者所有有效委託的 `totalCap` 加總；擁有者可不經 Gateway 撤銷（`revokeMandate`，或任何人憑簽名呼叫 `revokeMandateFor`），之後只有界線內的憑證仍可結算 |
| 委派簽名的 Exit 挑戰，委託已撤銷且超出撤銷界線，或額度已用完 | 該筆略過、不 revert、發 `MandateChallengeSkipped`、不標記為已挑戰；之後仍可用擁有者本人的簽名挑戰（§3）。其餘委派挑戰與本人簽的一樣保留全額 `maxCap` |

## 12. 跨鏈入金（Circle CCTP V2 ＋ 白名單 Solver 墊付）

> 2026-10-04 新增。取代 D11「凍結跨鏈 Solver」：跨鏈以本節的設計重啟，**仍不授予 `ROLE_CROSS_CHAIN`**。
> 舊版的 `CrossChainSettlement` 合約與「由見證者回報報銷」的流程已移除。

### 12.1 原則

- Vault 不變。跨鏈模組（`Solver` 合約）對 Vault 沒有任何角色：所有入帳都經無須許可的 `Vault.depositFor`／`depositToTreasury`，
  轉入的是真實的 USDC。Vault 的償付不變式不受影響；`chain.verifyDeployment` 仍要求 `ROLE_CROSS_CHAIN` 為零地址。
- 鏈下帳本的入帳來源不變：只有 Indexer 套用 Vault 的 `Deposit` 事件才會增加使用者餘額（§7）。
  跨鏈相關的資料表（`CrossChainDeposit`、`CrossChainCursor`、`SolverEvent`）只追蹤流程，不是帳本。
- 受益人與金額只來自 Circle 已證明的訊息。Gateway、Solver、代送交易的人都不能更改。

### 12.2 角色

| 角色 | 可做的事 | 不能做的事 | 失效／作惡時的後果與退路 |
|------|---------|-----------|------------------------|
| 使用者 | 在來源鏈燒毀 USDC；自行送出 `settle` | — | — |
| Solver（owner 白名單） | 存入流動性；以自己的流動性墊付；提走流動性 | 自填金額或費用；為不存在的燒毀取得報銷 | 墊錯（來源鏈重組、欄位不符、訊息始終未到）只損失自己的流動性；被移出白名單後仍可提款並收到已墊付項目的報銷 |
| 轉送者（任何人；Gateway 以送出者金鑰執行） | 以 Circle 的證明送出 `settle` | 決定款項去向 | 停機：使用者自行向 Circle 取得證明並送出 `settle` |
| Circle（CCTP 與證明服務） | 證明來源鏈的燒毀、在目標鏈鑄幣 | — | 停止出證明：尚未報銷的 Solver 流動性與未墊付的入金停在途中，直到恢復。**這是外部信任依賴** |
| owner | 白名單、啟用／停用來源 domain、費率（各上限 3%）、UUPS 升級、取回帳外餘額 | 以合約現有的函式動用 Solver 的流動性（`sweepUnaccounted` 以合約餘額減去流動性總和為上限） | 測試網為單一 EOA、無 timelock（D17）。owner 可以：(1) 停用來源 domain，使該鏈所有在途訊息的 `settle` revert 直到重新啟用——因 `destinationCaller` 是本合約，這段期間沒有其他人能完成接收，未墊付的入金與 Solver 的報銷都會停住；(2) 調整費率，影響之後才執行的墊付與直接入帳；(3) 經升級改寫任何規則。**皆屬已揭露的信任假設** |

### 12.3 流程

1. 使用者在來源鏈呼叫 Circle `TokenMessengerV2.depositForBurnWithHook(amount, 目標 domain, mintRecipient, USDC, destinationCaller, maxFee, minFinalityThreshold, hookData)`。
   `mintRecipient` 與 `destinationCaller` 都是目標鏈的 `Solver` 合約；`hookData = abi.encode(address beneficiary, bytes32 salt)`。
2. **墊付**（快速入帳）：白名單 Solver 確認燒毀達到設定的來源鏈確認數後呼叫 `fulfillIntent(Intent)`，
   合約自 Solver 的流動性把 `userAmount` 經 `Vault.depositFor` 記給受益人、`platformFee` 經 `depositToTreasury` 記入國庫。
3. **報銷／直接入帳**：Circle 出具證明後，任何人呼叫 `settle(message, attestation)`。合約在同一筆交易內呼叫
   `MessageTransmitterV2.receiveMessage`（由 Circle 的合約驗證證明、防重放並鑄幣），以實際收到的 USDC：
   - 該 intent 已墊付（`FRONTED`）→ 補回墊付 Solver 的流動性（`SETTLED`）。
   - 其餘（未墊付，或內容相同的另一筆入金）→ 扣除平台費後直接存入受益人的 Vault 餘額（`DIRECT`）。

### 12.4 規則

- `intentId = keccak256(abi.encode(chainid, Solver 合約, sourceDomain, messageSender, beneficiary, amount, maxFee, salt))`。
  墊付時由 Solver 提供欄位，`settle` 時由已證明的訊息重算；兩者不完全相同就不會報銷（該筆入金改為直接入帳）。
  不使用 CCTP nonce：V2 的 nonce 由 Circle 在證明時指定，墊付當下未知。
- 金額由合約依費率計算：`platformFee = amount × platformFeeBps / 10000`、`spread = amount × solverSpreadBps / 10000`（皆捨去）。
  - 墊付：`userAmount = amount − maxFee − platformFee − spread`；Solver 墊出 `userAmount + platformFee`，之後收到 `amount − feeExecuted`。
    因 `feeExecuted ≤ maxFee`，報銷額不低於墊出額加價差。
  - 直接入帳：`userAmount = (amount − feeExecuted) − platformFee`，不收價差。
- `maxFee` 與 `minFinalityThreshold` 寫在燒毀交易（或使用者的簽名）裡，送出後不能更改。三種付款方式（錢包燒毀、§13.2 免 gas、§14 Zap）的前端
  在簽名或送出前都核對：finality 依使用者選的入帳方式（1000 或 2000），不採信 Gateway 的回報；`maxFee` 不得超過燒毀金額的 0.25%
  （前端的核對，不是合約規則；Gateway 依 Circle 費率算出的上限約 0.01%）。這是為了在 Gateway 被入侵時，限制它能從入金中吃掉的金額。
  免 gas 的代送手續費目前沒有同樣的上限（使用者在簽名前看得到金額）。
- 一筆燒毀只入帳一次：CCTP 以 nonce 防重放；墊付以 `intentId` 去重。墊付與 `settle` 誰先上鏈都不會雙付——
  `settle` 先到則之後的 `fulfillIntent` revert；墊付先到則 `settle` 走報銷。
- `hookData` 不是恰好 64 bytes、或受益人為零地址／非 EVM 地址時，受益人為來源鏈的呼叫者（`messageSender`）、`salt = 0`。
  目前只支援 EVM 來源鏈：`messageSender` 本身為零或不是 EVM 地址時 `settle` revert（`Solver__NoBeneficiary`）；
  若該訊息改由他人直接在 MessageTransmitter 收取，USDC 會鑄給本合約而沒有入帳，需由 owner 以 `sweepUnaccounted` 處理（FIX_PLAN CP-7）。
  接入非 EVM 來源鏈前須先修改合約。
- `settle` 只接受：目標 domain 為本鏈、來源 domain 已啟用、訊息的 `sender` 是該來源鏈已登記的 TokenMessenger、`recipient` 是本鏈的 TokenMessenger、
  `mintRecipient` 是本合約；且本筆交易實際收到的 USDC 必須等於 `amount − feeExecuted`。

### 12.5 參數

| 參數 | 值 | 位置 |
|------|----|------|
| `platformFeeBps`／`solverSpreadBps` | 測試網 10／20；上限各 300 | Solver 合約（owner） |
| 來源鏈確認數 | 每條來源鏈各自設定；預設 2（測試網腳本：Ethereum Sepolia 2、Arbitrum Sepolia 240） | Gateway 設定 `CROSSCHAIN_SOURCE_<chainId>_CONFIRMATIONS`（舊格式 `CROSSCHAIN_SOURCE_CONFIRMATIONS`；參考 Solver 的風控，不是鏈上保證） |
| 啟用的來源 domain | 每條來源鏈一個；目前為 Ethereum Sepolia（0）、Arbitrum Sepolia（3） | Solver 合約（owner 以 `setSourceDomain` 登記；見 §12.10） |
| 參考 Solver 的單筆上下限、未報銷總額上限 | `SOLVER_MIN_AMOUNT`／`SOLVER_MAX_AMOUNT`／`SOLVER_MAX_PENDING` | Gateway 設定 |
| `minFinalityThreshold` | 2000（標準，Circle 不收費，證明需等來源鏈 finality）／1000（快速，Circle 收費） | 使用者於燒毀時指定 |

### 12.6 Gateway 的三個 worker

| worker | 工作 | 結果未知時 |
|--------|------|-----------|
| `cctpWatcher` | 每條來源鏈各自一個迴圈、各自一個游標：掃該鏈 TokenMessenger 的 `DepositForBurn`（只到 `head − 該鏈的確認數`），把指向本部署的燒毀寫入 `CrossChainDeposit`。一輪內的 head、`getLogs` 與區塊時間都問同一個端點（§10 的 RPC 端點規則） | 該條來源鏈的進度停在原地，下一輪重試（出 RPC 錯誤的端點冷卻、改用下一個）；其他來源鏈不受影響 |
| `solverBot`（參考 Solver；`SOLVER_KEY`） | 墊付前自行確認：燒毀指向本合約且 `destinationCaller` 是本合約、燒毀的是 USDC、已達確認數且區塊仍在主鏈、金額與曝險在上限內、鏈上該 intent 尚未處理、不是快速轉帳、Circle 的證明還沒出來 | 不改狀態；下一輪讀鏈上 intent 狀態，`FRONTED` 則補記，`NONE` 才再送 |
| `cctpRelayer`（送出者金鑰） | 向 Circle 查證明並送出 `settle`；只代送達到 `CROSSCHAIN_RELAY_MIN_AMOUNT`（預設 0.01 USDC）的未墊付入金，未達者由使用者自行送出 | 不改狀態；下一輪以 `usedNonces` 判斷。訊息已被別人接收時，以 Indexer 鏡像的事件結案。`settle` 連續無法送出（例如快速轉帳的證明過期）時，每三次丟棄保存的證明、請 Circle 重新出具並重查；重試間隔逐次拉長，第十次告警 |

**最終性核對**：墊付與 `settle` 的結果先依交易收據（1 個確認）記下，讓使用者儘快看到進度；等 Indexer 依 finality 掃過該區塊後，
轉送者以鏡像的事件核對（`frontFinal`／`settleFinal`）。鏡像不存在且鏈上也查不到（目標鏈重組掉該交易）時，該列退回前一個狀態，
由 bot 重新墊付或由轉送者重新 `settle`。使用者餘額不受這段影響：帳本只在 Indexer 套用 Vault 的 `Deposit` 事件時才增加。

`POST /crosschain/deposits` 只接受來源鏈交易雜湊，內容一律由 Gateway 向來源鏈 RPC 取得。
Solver 合約的事件由 Indexer 鏡像（`SolverEvent`、治理事件），不產生帳本分錄。

### 12.7 進度語意（`GET /crosschain/deposits/{id}` 的 `phase`）

| phase | 意義 |
|-------|------|
| `SOURCE_PENDING` | 已看到燒毀，來源鏈確認數不足 |
| `SOURCE_CONFIRMED` | 等待 Solver 墊付或 Circle 的證明 |
| `CREDITED_ON_CHAIN` | Vault 已在鏈上入帳；Gateway 帳本尚未反映（等該區塊達到 finality） |
| `CREDITED` | 帳本已反映，餘額可用於簽發；墊付的 Solver 尚未報銷 |
| `COMPLETED` | 帳本已反映且 CCTP 款項已到 |
| `REORGED`／`UNSUPPORTED`／`NEEDS_ATTENTION` | 來源鏈交易被重組／燒毀無法經本合約完成／訊息未經本合約被接收 |

### 12.8 已知限制與殘餘風險

- **外部信任**：Circle 的 CCTP 合約與證明服務。Circle 停止服務時，在途的入金與 Solver 的未報銷款項無法完成；已入帳的 Vault 餘額不受影響。
- **Solver 承擔的風險**：來源鏈在墊付後重組、或訊息始終未被證明。損失的是該 Solver 自己的流動性；協議不補償。
- **`destinationCaller` 未設為本合約的燒毀**：任何人可直接對 Circle 的合約完成接收，USDC 進入 Solver 合約但不入帳（`NEEDS_ATTENTION`）。
  需 owner 以 `sweepUnaccounted` 取回後人工轉交受益人——**這一段依賴 owner**。前端一律把 `destinationCaller` 設為本合約；參考 Solver 不墊付這類燒毀。
- **`destinationCaller` 指向其他地址、或燒毀的不是 USDC**：無法經本合約完成（`UNSUPPORTED`）。
- **Gateway 帳本的延遲**：Vault 鏈上入帳後，帳本要等該區塊達到 `safe`（D20）。Base Sepolia 實測 `safe` 落後 head 約 600～1100 個區塊（約 20～37 分鐘；TODO.md §19.4，2026-11-18）。不同 RPC 供應商對 `safe` 的落後程度不同（同一時間相差約 1000 個區塊），切換端點時 `safeBlock` 可能倒退，Indexer 當輪不前進；不影響正確性，重組偵測仍以保存的區塊 hash 為準。
- **費率變更**：owner 調整費率只影響之後的墊付與直接入帳；已墊付項目的報銷額只取決於實際鑄幣。
- **來源鏈手續費**：使用者需要來源鏈的原生代幣支付 gas（Email 嵌入式錢包亦同）。Gas 代付仍停用（D10）。
- **使用者不能拒絕墊付，也沒有最低實收的保護**：任何白名單 Solver 都可以在 `settle` 之前墊付（即使 Circle 的證明已經出來），
  使用者因此少收一筆價差。保證的下限是 `amount − maxFee − 平台費 − 價差`（以執行當下的費率計）。參考 Solver 的政策是不墊付快速轉帳、
  也不墊付證明已出的入金；白名單由 owner 管理。要由合約保證，需在 `hookData` 加入最低實收或不墊付的旗標——留待後續版本。
  墊付時使用者的實收已扣掉整個 `maxFee`，Circle 實際收取的 `feeExecuted` 較低時，差額 `maxFee − feeExecuted` 也歸墊付的 Solver，不退給使用者（審計 20261203 第 17 項，接受）。
- **實收金額的嚴格核對**：`settle` 要求實際鑄幣等於訊息的 `amount − feeExecuted`，不符即 revert。這是刻意的 fail-closed：
  兩者不符代表合約對訊息版面的理解與 Circle 的合約不一致，此時受益人與金額的解析同樣不可信。訊息不會被消耗，合約升級後可再次 `settle`；
  代價是在那之前該筆款項停住。兩條路徑（標準、快速）都已用 Circle 的真實訊息在測試網驗證相等成立。
- **依 1 個確認補記的墊付**：bot 在交易結果未知後由鏈上狀態補記的墊付沒有區塊高度，不經最終性核對；
  之後若該交易被重組掉，要等 `settle` 走直接入帳才自行修正，其間 API 會顯示為已墊付。
- **前端對 Gateway 回應的信任**：入金頁把 TokenMessenger、USDC 與 domain 與前端固定的 Circle 位址比對，並在目標鏈上讀取 Solver 合約的
  Vault／USDC／TokenMessenger／domain 加以核對。它無法分辨一個參照都正確、但邏輯被改過的仿冒 Solver 合約；
  要排除這種情況需在前端固定 Solver 位址。
- **後來才啟用跨鏈的部署**：Indexer 只鏡像它開始監看之後掃到的 Solver 事件；啟用前已掃過的區塊不回補（不影響帳本）。

### 12.9 推演檢查

| 情境 | 結果 |
|------|------|
| Solver 墊付後 Circle 出證明 | 受益人只入帳一次（墊付時）；Solver 收到 `amount − feeExecuted` |
| 沒有 Solver、或超過其上限 | Circle 證明後直接入帳，不收價差 |
| Gateway 全部停機 | 使用者向 Circle 取得證明後自行送 `settle`；Vault 入帳不需要 Gateway。Gateway 恢復後由 Indexer 入帳、轉送者依鏡像結案 |
| 重複送出同一則訊息 | Circle 的合約以 nonce 拒絕 |
| 偽造證明或竄改訊息 | Circle 的合約拒絕；沒有實際鑄幣就不會有任何入帳或報銷 |
| Solver 墊錯受益人或金額 | `intentId` 對不上：真正的受益人仍在 `settle` 時全額入帳，墊錯的款項由該 Solver 自負 |
| 墊付交易的回應遺失 | 不改狀態；下一輪由鏈上 intent 狀態補記，不會墊付第二次 |
| Solver 被移出白名單 | 不能再墊付或存入；仍可提走流動性，已墊付項目照常報銷 |
| 來源鏈重組掉尚未墊付的燒毀 | 標為 `REORGED`，不墊付；交易重新被納入後沿用同一列恢復（即使 log 序號改變） |
| 目標鏈重組掉墊付或 `settle` 交易 | Indexer 掃過該區塊後沒有鏡像：退回前一個狀態，重新墊付或重新 `settle`；受益人只入帳一次 |
| 保存的證明已失效 | 轉送者丟棄並請 Circle 重新出具；期間沒有交易上鏈 |
| Solver 事件的鏡像寫入失敗 | 成為死信、`/meta` 為 degraded，但不阻擋任何帳戶的簽發與出金（入帳由 Vault 事件決定） |
| owner 停用來源 domain | 該鏈在途訊息的 `settle` revert、訊息不被消耗；重新啟用後照常完成 |
| 兩條來源鏈各燒一筆 | 各自的游標與入金列；`intentId` 含 `sourceDomain`，兩筆互不相干；各只入帳一次 |
| 一條來源鏈的 RPC 停掉 | 只有那一條的監看與墊付停在原地；其他來源鏈照常（以交易雜湊登記該鏈的入金回 503）。有備援端點時下一輪改用備援端點掃描；範圍以該端點自己的 head 為上限（§10），落後的備援端點不會造成漏掃。恢復後補掃，不重複寫入（以來源鏈交易雜湊與 log 為鍵） |

### 12.10 多條來源鏈

> 2026-11-18 新增。目前的測試網來源鏈為 Ethereum Sepolia（chainId 11155111，domain 0）與 Arbitrum Sepolia（421614，domain 3），
> 目標鏈仍是 Base Sepolia（84532，domain 6）。兩條來源鏈都已在測試網完成入金、代送燒毀與跨鏈 Zap 的驗收（2026-11-18，見 TODO.md §18）。
> Arbitrum Sepolia 的 t02 情境 C（Gateway 全停、使用者自行 `settle`）不是整輪 t02 的一部分，而是以相同步驟單獨重現（續跑的餘額起點已失效）。
> Arbitrum Sepolia 的 Solver 登記與 SourceRouter 部署，是以等效的臨時腳本（相同的 forge 指令與 `setSourceDomain` 呼叫）完成的；
> repo 中 `deploy-solver.js --add-source` 與 `deploy-routers.js --source arbitrumSepolia` 的送交易模式尚未實跑（TODO.md XC-06e）。
> 參考 SDK 的代送燒毀（依 `deployment.source.chainId` 取 `burns[]` 並送 `sourceChainId`）沒有測試涵蓋（TODO.md XC-06h）。

合約不需要修改：`Solver` 以 mapping 記錄每個啟用的來源 domain 與其 TokenMessenger（owner 的 `setSourceDomain`），
`intentId` 含 `sourceDomain`；`SourceRouter` 每條來源鏈部署一份（`foundry/deployments/<來源 chainId>.source-router.json`）。
新增一條來源鏈的步驟：在該鏈部署 SourceRouter（選用，代送燒毀與跨鏈 Zap 需要）→ owner 在 Solver 登記該 domain
（`scripts/testnet/deploy-solver.js --add-source <鏈>`，同時寫入跨鏈 manifest 的 `sources[]`）→ Gateway 設定加入該鏈 → 重新啟動。
目標鏈的 Circle TokenMessengerV2 已登記各 domain 的對端，不需要也不能由本專案設定（腳本只唯讀確認）。

**Gateway 設定**（`Backend/src/core/crosschainSources.js`、`.env.example`）：

- 新格式：`CROSSCHAIN_SOURCES=11155111,421614`（順序即 API 列出的順序），每條以 `CROSSCHAIN_SOURCE_<chainId>_*` 各自設定
  RPC（`_RPC_URL` 為主要端點；選填的 `_RPC_URL_FALLBACKS` 為逗號分隔的備援端點，與目標鏈的 `RPC_URL_FALLBACKS` 同一個規則）、USDC、確認數、起始區塊、getLogs 範圍、瀏覽器、SourceRouter manifest、代送 gas 上限；domain 與 TokenMessenger 可省略
  （依跨鏈 manifest 的 `sources[]`、已知鏈的 domain、manifest 的 `source.tokenMessenger`）。
- 舊格式（`CROSSCHAIN_SOURCE_*`，含 `CROSSCHAIN_SOURCE_RPC_URL_FALLBACKS`、`SOURCE_ROUTER_MANIFEST`、manifest 的 `source`）仍可用，等同只有一條的清單。兩種格式不可混用。
- 啟動時拒絕（設定錯誤，行程不啟動）：chainId 重複或等於目標鏈；domain 重複或等於目標鏈的 domain；SourceRouter manifest 與該來源鏈或本部署不一致；
  **Solver 上沒有登記該 domain、或登記的 TokenMessenger 不同**（`getRemoteTokenMessenger`）；來源鏈 RPC 回報的 chainId 或 CCTP domain 與設定不符。
  選擇「拒絕啟動」而不是「停用該來源鏈」：這些都是部署設定錯誤，靜默停用會讓使用者以為可以入金而燒毀卻沒有人追蹤。
- 不擋啟動：來源鏈的 RPC 在啟動時**讀不到**。該來源鏈標為 `unverified`、暫不使用（不掃描、不墊付、不受理該鏈的登記與代送），
  每 `CROSSCHAIN_SOURCE_VERIFY_RETRY_MS` 重試核對；通過後恢復。執行期間才發現不一致時標為 `disabled` 並告警。
  這樣一條來源鏈的節點故障不會阻斷其他來源鏈與核心功能。

**隔離**：每條來源鏈各自的游標（`CrossChainCursor.id = "<來源 chainId>:<solver>"`）、各自的監看迴圈、各自讀 head；
來源鏈 RPC 的單一請求有逾時（`CROSSCHAIN_SOURCE_RPC_TIMEOUT_MS`）。Solver 墊付都在目標鏈、由同一把 `SOLVER_KEY` 送出，
所以仍在同一個迴圈內依序送出，只是每條來源鏈各取一批、某一條讀不到 head 時只略過那一條。代送燒毀每條來源鏈一個佇列（各鏈的 nonce 互不相干）。
入帳仍只經 `Vault.depositFor`；一筆燒毀只入帳一次的保證（CCTP nonce、`intentId` 去重）與來源鏈的數量無關。

**API**（`Gateway_interface.yaml`；舊欄位保留一個版本並標為 deprecated）：

| 端點 | 變更 |
|---|---|
| `GET /crosschain/config` | `sources[]` 每條加 `status`（`ok`／`unverified`／`disabled`）、`available`、`reason`、`sourceRouter`、`cctpFees`；頂層 `fees.cctp*` deprecated |
| `GET /crosschain/quote`、`POST /crosschain/deposits` | `sourceChainId`：只有一條來源鏈時可省略，多條時必填（40056）；未知的來源鏈 40055；該來源鏈不可用 50303 |
| `GET /gasless/config`、`POST /gasless/burn` | `burns[]`（每條有 SourceRouter 的來源鏈一筆；`burn` deprecated）；請求加 `sourceChainId`（`chainId` 為同義的舊欄位） |
| `GET /zap/config`、`GET /zap/quote` | `sources[]`（`source` deprecated）；報價可用 `sourceChainId` |
| `GET /meta` | `crosschain.sources[]`（各自的狀態與掃描進度；`source`、`watcher` deprecated）、`gasless.burnSourceChainIds`、`zap.sourceChainIds` |

**資料**：`CrossChainDeposit`、`CrossChainCursor`、`RelayRequest` 原本就以來源鏈 chainId 為鍵（代送燒毀的 `RelayRequest.chainId` 就是來源鏈），
不需要 migration；既有資料都屬於 11155111，舊的游標 id 也是 `11155111:<solver>`，換成新格式後沿用。

**限制**：來源鏈的「確認數」是 Gateway 的風控，不是最終性；Arbitrum 約 0.25 秒一個區塊，2 個確認不到 1 秒，測試網腳本設為 240（約 1 分鐘）。
排序器的軟確認之後仍可能因 L1 重組而改變，損失由墊付的 Solver 承擔（§12.8）。2026-11-18 使用者決定維持此設計：不改等 `safe`／`finalized` 標籤，墊付速度優先，重組風險由 Solver 承擔。Circle 的費率依來源 domain 不同，報價與 `cctpFees` 各自查詢。

---

## 13. Gasless 代送（簽名授權加代送者）

使用者只簽名，交易由代送者送出並付 gas。實作在 `foundry/src/{RouterBase,DepositRouter,SourceRouter}.sol`、`Vault.sol` 的 `*WithdrawFor`、
`Backend/src/gasless/`、`Backend/src/workers/gaslessRelayer.js`。未設定 `GASLESS_ENABLED=true` 時不提供。

本專案不採用 ERC-4337 與第三方 Paymaster：D12 只支援 EOA，而 EOA 加上「簽名授權＋代送者」就能達到使用者不持有 gas 代幣的效果。
`PaymentGateway` 合約與 `ROLE_PAYMENT_GATEWAY` 維持停用（D10）；代送者與 Router 都不持有任何 Vault 角色。

### 13.1 原則

- 代送者沒有鏈上特權，也不能更改使用者簽過的任何條件。它付 gas，收取簽名中寫明的手續費，僅此而已。
- 帳本規則不變：入帳只來自 Vault 的 `Deposit` 事件，出金由 `Withdrawn` 事件銷帳。代送流程的資料表（`RelayRequest`）只追蹤進度。
- 代送失敗或 Gateway 停機時，使用者的資金沒有變動：授權沒被使用就什麼都沒發生；出金的 proof 仍可由帳戶自行送出。

### 13.2 入金與跨鏈燒毀

使用者簽 USDC 的 EIP-3009 `ReceiveWithAuthorization{from, to, value, validAfter, validBefore, nonce}`，其中 `to` 是 Router。
`receiveWithAuthorization` 只有收款合約本身能呼叫，所以這份簽名只能經由 Router 使用。

`nonce` 不是隨機數，而是由 Router 依其餘條件重算：

| 合約 | nonce |
|---|---|
| DepositRouter（目標鏈） | `keccak256(abi.encode(DEPOSIT_TAG, chainid, router, beneficiary, fee, feeRecipient, salt))` |
| SourceRouter（來源鏈） | `keccak256(abi.encode(BURN_TAG, chainid, router, beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt))` |

送出交易的人更改其中任何一項，Router 算出的就不是使用者簽過的 nonce，USDC 會拒絕。金額與期限則在 EIP-3009 的簽名本身。

- Router 收款後把 `fee` 付給 `feeRecipient`，其餘存入 `Vault.depositFor(beneficiary)`，或在來源鏈以 CCTP 燒毀（之後同 §12；
  目標鏈看到的 salt 為 `keccak256(abi.encode(payer, salt))`，付款人取自 Router 的 `Burned` 事件）。
- 手續費付給簽名指定的收款人，不是「誰送出就給誰」。任何人都能送出這筆交易，但抄走交易搶先送出的人拿不到手續費，
  代送者也不會因此白付 gas 之外再損失收入。`feeRecipient` 為零地址時才付給 `msg.sender`（由使用者自己選擇開放給任何代送者）。
- 規則：`fee < amount`；跨鏈另有 `maxFee < amount − fee`。Gateway 另要求 `fee` 不低於設定的下限、扣費後不低於最低金額、
  `validBefore` 至少比該鏈的時間晚 `GASLESS_MIN_VALIDITY_SECONDS`。
- Router 不可升級、沒有 owner、交易之間不留資金。誤轉進去的代幣無法取回（沒有任何管理函式）。
- 多條來源鏈（§12.10）：每條來源鏈各有一個 SourceRouter，nonce 含該鏈的 `chainid` 與 Router 位址，所以一份簽名只能在簽的那條來源鏈使用。
  `POST /gasless/burn` 以 `sourceChainId` 指定來源鏈；代送者在各來源鏈共用同一把金鑰（`GASLESS_SOURCE_RELAYER_KEY`，未設定時同目標鏈的代送者），
  但每條來源鏈一個佇列、各自的 gas 上限（`CROSSCHAIN_SOURCE_<chainId>_MAX_GAS_PRICE_GWEI`）與確認數。

### 13.3 出金

沿用 §4 的 `WithdrawProof`。`Vault.userWithdrawFor`／`providerWithdrawFor` 與自行出金做相同的檢查（期限、nonce、簽署者、每日上限、可動用額、pause），
帳戶由參數指定，款項只付給該帳戶。

自行出金時「帳戶本人送出交易」就是同意。代送時改由 Vault 驗證帳戶對 `WithdrawRequest{account, amount, timestamp}`（domain A）的簽名，
也就是帳戶向 Gateway 申請出金時簽的那一份，且只在簽名後 `RELAY_CONSENT_WINDOW`（2 小時）內有效。
`timestamp` 不得晚於區塊時間 `RELAY_CONSENT_MAX_SKEW`（300 秒，與 Gateway 的 `SIGNATURE_WINDOW_SECONDS` 一致）以上：
未來時間戳會讓有效期從未來才起算，等於長期有效（FIX_PLAN C-7）。
每份同意（`WithdrawRequest` 的 EIP-712 digest）只能用於一次出金（`isRelayConsentUsed`；決策 D-b：記錄已用的同意，不改簽名格式）。
被 revert 的嘗試不會把同意標為已用。Gateway 每次代送出金本來就使用新的出金請求簽名，不受影響。
因此單有出金簽署金鑰不足以把任意帳戶的餘額推出 Vault；還需要該帳戶近期對同一金額簽過、且尚未用過的出金請求。

出金代送不收費，由 Gateway 補貼：每個帳戶每 24 小時有次數上限，全體另有每日總量上限。超過時不簽出 proof（整筆回滾），
帳戶可改為不要求代送、自行送出。

### 13.4 代送者（`gaslessRelayer`）

每筆請求的處理一律先讀鏈上的「是否已使用」（`USDC.authorizationState` 或 `Vault.isNonceUsed`，與同一輪讀到的區塊高度一致地讀取）：

1. 已使用：不再送。依交易收據或 Router 的事件結案；送出者不是本服務時記為 `external`。
   授權已被使用但 Router 沒有事件，表示使用者在代幣合約上取消了授權：隔一段時間再確認後標為 `CANCELLED`。
2. 未使用：先處理已廣播的交易（查收據、原樣重播），再判斷是否過期（`EXPIRED`），最後才建立新的交易。
3. 未知（RPC 錯誤等）：不改狀態。

送出的方式是先簽名並保存交易、再廣播。廣播的回應遺失或等不到確認時，請求停在 `SENT` 並帶著交易雜湊；之後只會原樣重播同一筆已簽交易。
只有代送者帳戶的 nonce 已被別的交易用掉、而這筆交易沒有收據（依 §17 規則 5：寬限期後再查一次收據）時，才重新建立交易。
重送、節點回應的分類、放棄與被取代的判定依 §17；代送不加價。

| 狀態 | 意義 |
|---|---|
| `QUEUED` → `SENT` | 已受理 → 已簽名並廣播 |
| `CONFIRMED` | 交易有 1 個確認。`finalized = true` 才是已達 finality 並再次核對過收據；之前若被重組掉且授權仍未使用，退回 `QUEUED` 以同一份授權重送 |
| `FAILED` | 模擬或執行 revert，且鏈上確認授權未被使用。資金沒有變動；同一份簽名可以重新送件 |
| `EXPIRED` | 期限已過而未使用。出金 proof 的帳本回收仍由 `reclaimCron` 在 finality 區塊確認 nonce 未使用後進行 |
| `CANCELLED` | 授權已被使用者取消 |

這些狀態都不改變帳本。`CONFIRMED` 也不代表帳本已更新：入金看 `credit.ledgerApplied`，跨鏈看對應的跨鏈入金，出金看 `withdrawal.status`。

### 13.5 已知限制與殘餘風險

- 手續費下限是營運者設定的固定金額，不隨 gas 價格調整。gas 價格高於 `GASLESS_MAX_GAS_PRICE_GWEI`（選填）時代送者暫不送出；
  未設定上限時，gas 高漲期間代送者可能虧損。代送的總支出沒有鏈上的上限，需以監控與金鑰內的餘額控制。
- 目標鏈的代送預設與結算共用送出者金鑰（同一條 nonce 序列，彼此會互相等待）；設定 `GASLESS_RELAYER_KEY` 可分開。
- 來源鏈的代送者地址在每條來源鏈都需要原生代幣付 gas；某一條來源鏈的 RPC 不可用時，只有那一條的代送燒毀停住（請求留在佇列，授權過期即 `EXPIRED`）。
- 同一把金鑰只應由一個行程使用。多個行程不會造成重複入帳或出金（鏈上的 nonce 只能用一次），但會多付 revert 的 gas。
- 使用者可以在送件後自己搶先使用或取消授權，讓代送者的交易 revert。損失的是代送者的 gas；手續費下限與每帳戶的排隊上限是唯一的防護。
- EIP-3009 只有支援它的代幣才能使用（Circle 的 USDC 支援；啟動時會核對 `DOMAIN_SEPARATOR`）。
- 代送出金（審計 20261203 第 21、22 項，接受）：帳戶簽過的出金請求若改走直接出金（`userWithdraw`／`providerWithdraw`），合約不會把它標記為已用；
  持有出金簽名金鑰的一方可在請求有效期內，以代送路徑（`*WithdrawFor`）配一份新的 `WithdrawProof` 再送一次，造成第二筆同額出金。
  款項只會付給帳戶本人，不會轉給第三方；影響是帳戶多出金一次。要由合約排除，需把請求的雜湊放進 `WithdrawProof`（型別變更，配合重新部署）。
- 每日出金上限是固定時間窗（自窗口內第一筆出金起算 24 小時後重設），不是滑動窗口；跨重設點最多可在短時間內出金約兩倍上限（審計 20261203 第 18 項，接受）。

### 13.6 推演檢查

| 情境 | 結果 |
|---|---|
| 代送者把手續費改高、把受益人或手續費收款人換成自己 | nonce 不符，USDC 拒絕（`invalid signature`） |
| 同一份簽名重送、回應遺失、等待逾時 | 只有一列請求；在途的交易只會被原樣重播，授權在鏈上只生效一次 |
| 別人抄走交易搶先送出 | 入金照常完成；手續費仍付給簽名指定的收款人；Gateway 記為 `external` |
| 使用者送件後把錢轉走或取消授權 | 模擬 revert → `FAILED`，或 `CANCELLED`；沒有任何入帳 |
| 已確認的代送交易被重組掉 | finality 核對時發現收據不在且授權未使用 → 退回 `QUEUED` 重送；使用者不需要重新簽名 |
| 出金簽署金鑰外洩 | 沒有帳戶本人近期的出金請求簽名，不能代送任何帳戶的出金 |
| Vault 暫停 | 代送出金被拒並標為 `FAILED`；proof 不受影響，恢復後帳戶可自行送出，逾期由既有流程回收 |
| Vault 暫停時的入金與跨鏈燒毀 | 不受影響：`DepositRouter` 經 `Vault.depositFor` 入帳（不受 pause 影響，§3），代送入金照常完成；跨鏈燒毀在來源鏈進行，目標鏈的 Solver 也經 `depositFor` 入帳。只有自行呼叫 `Vault.deposit()` 被擋。款項要等恢復後才能出金，或走 Exit |
| Gateway 停機 | 沒有代送；已簽的授權逾期失效。入金可改為自行送交易，出金可自行送 proof 或走 Exit |

## 14. 原子化 Zap（Uniswap v3 → USDC → 入金或燒毀）

一筆交易完成「把其他代幣換成 USDC」與「入金」（同鏈，`DepositRouter.zapAndDeposit`）或「CCTP 燒毀」（跨鏈，`SourceRouter.zapAndBurn`）。
交易由使用者自己送出；Gateway 只提供唯讀的報價（`/zap/quote`，Uniswap QuoterV2 的 `eth_call`）。Vault 仍只持有 USDC（D9）。

- `swaps[]`：每筆 `{tokenIn, amountIn, path}`。`tokenIn` 為零地址表示 ETH（Router 先包成 WETH）；`tokenIn` 就是 USDC 時 `path` 留空、不換幣。
  可以有多筆輸入與多跳路徑，合併成一次入金或一次燒毀。
- Router 的檢查：路徑必須由輸入代幣開始、以 USDC 結束；`msg.value` 必須恰等於 ETH 輸入的總和；實收以餘額差計算；
  總產出不得低於 `minUsdcOut`；超過 `deadline` 即失敗。
- 輸入必須被完全用掉。池子的流動性不足時 Uniswap 只會成交一部分，而報價合約不會標示部分成交；這時 Router 讓整筆交易失敗
  （`Router__PartialFill`），不會把沒用掉的輸入留在合約裡。使用者應改用較小的金額或別的路徑。
- 跨鏈 Zap 的燒毀金額是實際換得的 USDC，送出前無法確知；`maxFee` 依報價估計：以試算產出與 Circle 回報的費率計算（快速與標準各用自己的費率，
  與 `/crosschain/quote` 相同），再加 2% 與 1 個最小單位的餘量；費率為 0 時為 0。之後的流程同 §12。
- 多條來源鏈（§12.10）：每條部署了 SourceRouter（含 Uniswap 設定）的來源鏈都提供跨鏈 Zap（`GET /zap/config` 的 `sources[]`）；
  報價以 `chainId`（或 `sourceChainId`）指定來源鏈，Circle 費率依該鏈的 domain。各鏈 Uniswap 的位址與池子不同（Arbitrum Sepolia 的 WETH 由 SwapRouter02 的 `WETH9()` 讀出）。

限制：報價只是試算，實際成交量以鏈上為準。測試網的池子價格是任意的、流動性也可能變動。轉帳時扣費的代幣可以使用，但產出以實收計算。
Router 沒有 owner，也沒有取回誤轉資金的函式。

## 15. 點對點會話協議（鏈下）

參考實作在 `Backend/sdk/common/session.js`、`sdk/provider/`、`sdk/agent/`。這一層只在使用者與供應商之間進行，合約與 Gateway 都不驗證這些簽名；
供應商不採用時，憑證退回單純的持有者憑證。

型別（EIP-712，domain A，以 Vault 為 `verifyingContract`；型別名稱與鏈上會驗證的型別不同，簽名不能互相冒用）：

| 型別 | 簽署者 | 內容 |
|---|---|---|
| `SessionKey{macaroonId, sessionKey, expiresAt}` | 這張憑證 `LockAuthorization` 的簽名者，簽一次（擁有者本人簽的憑證由擁有者簽；委派金鑰簽的憑證由同一把委派金鑰簽） | 授權一把臨時金鑰代表這張憑證發出請求 |
| `Voucher{macaroonId, seq, cumulativeAmount, requestHash}` | 會話金鑰，每次呼叫 | 序號必須恰為下一個；累計金額必須恰好增加這次的價格；綁定這次請求的方法、路徑與內容 |
| `Receipt{macaroonId, seq, cumulativeAmount, responseHash}` | 供應商，每次成功的呼叫 | 確認到這個序號為止的累計金額，並綁定回應的狀態碼與內容 |

HTTP 標頭：`PAYMENT-REQUIRED`、`PAYMENT-SIGNATURE`、`PAYMENT-RESPONSE` 依 x402 v2（base64 的 JSON）；
`X402-SESSION`、`X402-VOUCHER`、`X402-RECEIPT` 是本專案的擴充。

**簽名者規則（支出委託，§5.1）**：`SessionKey` 的簽名者**必須等於這張憑證 `LockAuthorization` 的簽名者**。供應商可以從 `userSignature` 還原出憑證的簽名者，不需要改型別；
`verifySessionKey(ctx, envelope, expect)` 以 `expect.signer`（憑證的簽名者）驗證，並回傳 `signer`（沒有 `signer` 時退回 `expect.payer`，兩者都沒有就拒絕，不會放行）。
委派金鑰因此不能替擁有者本人簽的憑證綁定會話。供應商以 `session_not_signed_by_payer` 拒絕簽名者不符的授權。

作用：

- 截取 `PaymentPayload` 的人沒有會話金鑰，無法發出請求。會話金鑰一旦綁定，之後沒有 Voucher 的請求一律拒絕。
- 供應商回報的金額有使用者（經會話金鑰）簽過的累計金額為憑；使用者有供應商簽過的票根為憑。
- 主金鑰只在開始時簽兩次（圈存授權、會話金鑰），之後的呼叫不需要主金鑰，也不經過 Gateway。
- 失敗的呼叫（4xx、5xx）不計費，沒有票根，序號不前進。

殘餘風險（如實）：

- 鏈上結算不驗證 Voucher。供應商仍可回報高於最後一張 Voucher 的金額（上限是 `maxCap`）；這時 Voucher 與 Receipt 是使用者在爭議中可出示的證據，
  而爭議的判定仍受 §6 的限制（協議看不到服務內容）。因此代理端的花費上限應以「開出的憑證的圈存額度總和」計算，不能只看已付金額；
  既有會話被供應商拒絕而自動換新憑證時也要計入（參考做法：`Backend/examples/agent-mcp`，2026-11-08）。
- 公平交換無法完全保證：供應商收到第 N 張 Voucher 後可以不提供服務。損失上限是一次呼叫的價格。
- 402 回應沒有簽名，轉送者可以改動其中的價格。使用者依改過的價格簽出的 Voucher 會被誠實的供應商拒絕（金額不符），不會被多收；
  但會浪費一次圈存。代理端以每分鐘開新會話的上限限制這種干擾。
- 供應商的「同一張憑證只簽一份用量回報」靠持久的 store 保證（比較後寫入、回報只保存一份）。所有處理同一個供應商地址的行程必須共用同一個 store；
  store 遺失或各用各的時，同一張憑證可能被簽出第二份不同金額的回報，而雙簽是可被罰沒的（D14）。

代理端（`sdk/agent`；給 LLM 代理用的 MCP server 包裝在 `Backend/examples/agent-mcp`，不屬於協議）的信任起點是自己的設定與自己的 RPC，不是 Gateway：Vault 與 Registry 的位址由設定給定，USDC 由代理自己讀鏈上的 Vault；
補充餘額時要簽的授權與要送的交易都由代理自己組，Gateway 回傳的位址只用來核對，金額與手續費受預算政策的上限約束。

代管模式（規劃 AGENT_APPROVAL_PLAN §6.4；協議與合約不變）：代理沒有擁有者的私鑰，建構時只給 `payer` 與唯讀的 `provider`（可選 `signer`；`wallet` 等同 signer + provider + payer）。
擁有者在主控台簽好 `LockAuthorization`、`SessionKey`（或 exact 的 EIP-3009），代理以 `adoptSession()`（匯入憑證與會話授權，本機驗證付款人、供應商、期限、SessionKey 的簽名者與期限）、
`buildExact()`＋`submitExact()`（組出要簽的 TransferWithAuthorization、送出已簽的授權）接手，之後只用會話金鑰簽 Voucher。沒有 signer 時，開新會話、`payExact()`、gasless／zap 補充餘額都拋 `signer_required`。
會話以 `macaroonId` 為鍵保存（`sdk/agent/store.js`），另有「(clientId, 供應商) → 目前使用的 macaroonId」索引，某個客戶端用不到別的客戶端的會話；送出 Voucher 前先寫入進行中紀錄，重啟時一律停用並標為 UNKNOWN（`recoverInFlight()`）。
Voucher、Receipt 與 SessionKey 授權另存於只增不減的證據紀錄，不隨會話被拒絕或被取代而刪除。`fetch` 只用於 Gateway，`providerFetch` 用於連往供應商的請求。

委託模式（支出委託，§5.1；協議與合約不變）：代理建構時另給獨立的 `delegate: { signer, mandateHash }`（已在 Vault 登記的委派金鑰，地址必須不同於 `payer`），沒有擁有者的 `signer`。規則：

- 委派簽名者**只**用在開新會話時的 `LockAuthorization`（`user` 必須是 `payer`）與 `SessionKey`（`_requireSessionSigner`：有擁有者的 `signer` 就用它，否則用 `delegate.signer`）。
  它包了一層，只接受這兩種 typed data（其餘一律拋 `DELEGATE_SCOPE`；domain 必須是這個部署的 Vault）。
- `payExact`、補充餘額（Gasless、Zap）仍走擁有者的 `signer`，沒有就拋 `signer_required`；委派簽名者永遠不會被這些路徑取用。
- 只對在 402 的 `extra.delegatedSigners` 宣告支援的供應商開委託憑證（沒宣告就拋 `DELEGATION_NOT_SUPPORTED`，停在簽發之前，不占用委託額度）；
  供應商以 `invalid_user_signature` 或 `session_not_signed_by_payer` 拒絕委派簽名的憑證時，**不自動重開**（同樣的委派簽名只會再被拒），改回報 `PAYMENT_REJECTED`，
  並在這個行程內一段時間不再對該供應商開委託憑證（`DELEGATION_REFUSED`）。其他原因（會話已關閉、即將到期）照常換一張憑證。
- `adoptSession` 預設只接受擁有者本人簽的憑證；有設定 `delegate` 時才接受委派簽名，此時簽名者必須是那把委派金鑰、供應商必須宣告 `delegatedSigners`；憑證的 `auth.user` 必須是這個代理的 `payer`，
  會話授權的簽名者必須等於憑證的簽名者；回傳 `payer`（= `auth.user`）、`signer`、`delegated`。

### 15.1 證據包（代管模式，`settle402-agent-evidence-v1`）

代管的代理服務（`Backend/agent-service`）對每張憑證輸出一份證據包，供擁有者在爭議時出示、匯出與備份，並讓第三方可以重算雜湊。合約與 Gateway 不驗證證據包，也不依賴它；它的可信度來自裡面每一項本身的簽名（見下）。證據包不含任何私鑰（會話金鑰的私鑰只在代理服務的加密儲存內，期限到就銷毀）。

**欄位**（`GET /console/credentials/:macaroonId/evidence` 的回應帶有這些欄位；以下十六個欄位構成證據包，順序僅為說明，序列化時依鍵名排序）：

| 欄位 | 型別 | 內容 |
|---|---|---|
| `version` | 字串 | 固定為 `settle402-agent-evidence-v1` |
| `chainId` | 整數（JSON 數字） | 憑證所在的鏈（簽名的 EIP-712 domain 用的鏈 ID） |
| `macaroonId` | 字串 | 憑證的 UUID（沒有 UUID 時是雜湊） |
| `macaroonIdHash` | 字串 | `keccak256(UTF-8(小寫 UUID))`，鏈上與 Voucher、Receipt 使用的 `macaroonId`（小寫、0x 開頭、32 位元組） |
| `owner`、`provider` | 字串 | 付款人與供應商地址（小寫） |
| `maxCap`、`price` | 字串 | 圈存上限與單次價格（USDC 最小單位，十進位字串） |
| `expiresAt` | 字串 | 憑證到期時間（ISO 8601，UTC，含毫秒） |
| `credential` | 物件或 `null` | 憑證本身：x402 的 `PaymentPayload`（擁有者的 `LockAuthorization` 簽名與 Gateway 的圈存附署）；服務沒有保存時是 `null` |
| `sessionKey` | 字串或 `null` | 會話金鑰的地址（只有地址） |
| `sessionKeyGrant` | 物件或 `null` | 擁有者簽的 `SessionKey` 授權（`{ grant, signature }`） |
| `vouchers` | 陣列 | 會話金鑰簽的每一張 Voucher，依序號遞增；每項 `{ seq, method, path, at, voucher }`。Voucher 內的 `requestHash` 就是這次請求（方法、路徑、內容）的雜湊 |
| `receipts` | 陣列 | 供應商簽的每一張票根，依序號遞增；每項是供應商回傳的 Receipt（內含 `responseHash`，綁定回應的狀態碼與內容）與它的簽名 |
| `invalidReceipts` | 陣列 | 驗證失敗而沒有採信的票根（`{ seq, reason, receipt, at }`），保留作為供應商行為的證據 |
| `events` | 陣列 | 狀態事件（`{ event, reason, seq, at }`，例如 `retired`、`unknown_in_flight`、`key_destroyed`），依發生順序 |

請求與回應的雜湊不另設欄位：它們已經在 Voucher 的 `requestHash` 與 Receipt 的 `responseHash` 內，並受簽名保護。服務不保存請求與回應的內容原文（請求原文執行後即清除；結果只保留有限期限），所以證據包證明的是「簽署過的雜湊與累計金額」，不是內容。

回應裡另有不屬於證據包、不參與雜湊的欄位：`generatedAt`、`note`、`requestId`、`strict`、`state`、`calls`、`cumulative`、`keyDestroyedAt`（隨時間或服務內部狀態而變），以及 `bundleHash` 本身。回應一律輸出全部十六個欄位；沒有值時是 `null`（`credential`、`sessionKey`、`sessionKeyGrant`）或空陣列。欄位不存在與值是 `null` 是不同的證據包（雜湊不同）。

**序列化與雜湊**：

```
bundleHash = keccak256( UTF-8( JCS( 證據包 ) ) )
```

- JCS 是 RFC 8785（JSON Canonicalization Scheme）：物件成員依鍵名的 UTF-16 code unit 順序排序，不含空白；字串依 JSON 的最短跳脫（`\b \t \n \f \r \" \`，其餘小於 0x20 的控制字元用小寫的 `\u00xx`，斜線與非 ASCII 字元不跳脫，孤立的 surrogate 輸出成小寫 `\udXXX`）；數字依 ECMAScript `Number::toString`（RFC 8785 §3.2.2.3），NaN 與 Infinity 不合法。
- **金額一律是十進位字串**，不得使用 JSON 數字（超過 2^53 的整數無法在 JSON 數字中安全往返）。實作遇到 bigint 時先轉成十進位字串再輸出。整份證據包中只有 `chainId`、`at`（毫秒時間戳）與 `calls` 這類小整數是 JSON 數字；Voucher 與 Receipt 內的 `seq`、`cumulativeAmount` 也都是字串。
- 輸出的 UTF-8 位元組取 `keccak256`，結果是 `0x` 開頭、小寫的 64 個十六進位字元。證據包的字串逐位元組保留：不做 Unicode 正規化，不修剪空白。
- 雜湊只涵蓋上表的十六個欄位。驗證者從下載的 JSON 取出這十六個欄位、依 JCS 序列化、取 keccak256，應該等於回應的 `bundleHash`。證據包的內容會隨新的 Voucher、票根與事件而增加，所以同一張憑證在不同時間取得的 `bundleHash` 會不同；內容不變時，無論何時取得都相同。
- 共用向量：`Backend/test/fixtures/agent-evidence-vectors.json`（產生器 `gen-agent-evidence-vectors.js`，含 Unicode、鍵排序、空容器、數字邊界、大整數字串與完整證據包）。代理服務的 `src/payments/evidenceBundle.js` 與前端的 `frontend/libs/agent-evidence-hash.ts` 各自實作 JCS，都與同一份向量比對。

**與爭議頁的 `evidenceHashOf` 的關係**：`frontend/libs/protocol.ts` 的 `evidenceHashOf(text)` 把使用者輸入的一段文字做 NFC 正規化、去頭尾空白後取 `keccak256`，產生**上鏈用**的證據雜湊（`openDispute` 與供應商提交證據時的 `evidenceHash`，鏈上只存雜湊，原文由當事人保存並在仲裁時出示）。`bundleHash` 則是一整份結構化 JSON 的雜湊，用來證明匯出檔與代理服務的回應是同一份內容，**不上鏈**，也不做 NFC 或修剪。兩者用途不同、輸入不同，不能互相取代：要把證據包當作爭議證據時，保存證據包的 JCS 文字（或匯出檔）作為原文，再以 `evidenceHashOf` 對該文字取得鏈上雜湊；只有當該文字已是 NFC 且無頭尾空白時，兩種雜湊才會相等（JCS 的輸出通常如此，但這不是保證）。

**信任前提與限制**：

- 證據包是代理服務輸出的 JSON，`bundleHash` 只證明「內容與雜湊一致」，不證明內容真實。真實性來自各項的簽名：Voucher 是被授權的會話金鑰簽的，Receipt 是供應商簽的；第三方應逐項驗證，不應只比對 `bundleHash`。
  憑證與 `sessionKeyGrant` 的授權來源依憑證類型而不同：擁有者本人簽的憑證（v1）由擁有者簽 `LockAuthorization` 與 `SessionKey`；
  委託模式的憑證（v2，見下）則是**擁有者簽 `SpendingMandate`，再由已登記的委派金鑰簽憑證與會話授權**——擁有者沒有逐張簽名，所以「擁有者簽 `sessionKeyGrant`」這個前提不適用，
  驗證者要驗的是整條鏈：擁有者對委託的簽名、委派金鑰對 `DelegateAcceptance` 的簽名、登記交易（鏈上 `MandateRegistered`）、委派金鑰對憑證與會話授權的簽名。
  委託有效時，「擁有者沒有授權這張憑證」不構成退款理由（§6.2 的仲裁指引）。
- 代理服務持有會話金鑰，在金鑰銷毀之前可以補簽 Voucher（見規劃 §6.5）：Voucher 單獨不能證明擁有者同意了那次呼叫，爭議中的主要證據是供應商簽的 Receipt。金鑰在 `expiresAt` 加上回報寬限後銷毀，之後證據包不會再增加 Voucher。
- 協議看不到服務內容，證據包也不含內容；爭議的判定限制見 §6。
- 擁有者取得證據不必經過代理服務：可以以 AuthQuery 向 Gateway 取得授權、附署與供應商的回報（見規劃 §6.5）；證據包是代理服務保存的那一份。

### 15.2 證據包 v2（委託模式，`settle402-agent-evidence-v2`）

只有委派簽名的憑證使用 v2；擁有者本人簽的憑證與舊憑證維持 v1，歷史證據不動。v2 保留 v1 的欄位（`version` 改為 `settle402-agent-evidence-v2`），另加：

- `mandate`：`SpendingMandate` 的欄位、`ownerSignature`、`delegateSignature`、登記的交易雜湊與區塊（資料來源是 Gateway Indexer 的 `SpendingMandate` 資料表；兩份簽名由登記交易的 calldata 解出）；
- `signer`：委派金鑰的地址。

序列化與雜湊規則與 v1 相同（JCS 加 keccak256；金額一律是十進位字串）。供應商側的結算證據（§3、§9 使用的 `SettlementItem` 與離線提交資料）不變，不使用 v2。
v2 的欄位定義以代理服務的 `src/payments/evidenceBundle.js` 與共用向量為準；本節只記規則，實作狀態見 `TODO.md`。

## 16. 端對端加密（最小示範）

`Backend/sdk/common/e2ee.js`。不屬於核心支付協議；用來示範請求與回應的內容可以對中間的轉送者（API 聚合器、代理）保密。

- 供應商在 Registry 註冊時登記 32 bytes 的 X25519 公鑰。使用者必須從**鏈上**取得它，不採信 402 回應或轉送者提供的公鑰。
- 每次請求產生臨時 X25519 金鑰對，與供應商公鑰做 ECDH；以 HKDF-SHA256（salt 為兩把公鑰）衍生請求與回應各一把 AES-256-GCM 金鑰。
- 附加驗證資料綁定 `macaroonId`、`seq`、方法與路徑（回應另加狀態碼）：密文不能被搬到另一張憑證、另一個序號或另一個端點重放。
- Voucher 與 Receipt 簽的是線上傳送的內容（密文），所以轉送者改動密文或回應都會被發現。

限制：只保護內容，不隱藏後設資料（大小、時間、端點、付款人與收款人、金額）；不取代 TLS；供應商的長期私鑰外洩時，錄下的請求與對應的回應都能被解開；
目前的 Registry 只在註冊時設定公鑰，更換需要重新註冊。

## 17. 交易的送出、重送、加價與放棄（共用規則）

> 2026-10-29（第三輪審查 T-1～T-10）。供應商自行結算（`sdk/provider/settle.js`）、Gateway 的結算代送（`src/workers/settlementPoster.js`）
> 與 Gasless 代送（`src/workers/gaslessRelayer.js`）都依本節處理已簽名的交易。規則只實作在 `Backend/sdk/common/txpool.js`
>（純函式的狀態機，不呼叫 RPC）；`Backend/sdk/common/txrunner.js` 收集觀察、交給狀態機決定、執行動作並寫回紀錄。
> Gateway 引用這兩個 sdk 模組；sdk 不引用 `Backend/src`。
>
> 2026-10-30（第四輪審查 U-2～U-10）：放棄與加價改看「是否曾被節點接受」（規則 1、4、7）、收據查不到與同一輪廣播之後不判定放棄、
> 廣播紀錄的大小有上限、簽名與保存的錯誤不拋出、交易池以外的觀察只在需要時讀取。
>
> 2026-11-02（第五輪審查 V-4～V-7、V-9）：舊格式在途紀錄的期限（17.1）；替換交易出價過低也啟動加價計時（規則 1、7）；
> Gateway 在一輪開始時判定放棄或被取代時、以及上鏈但執行失敗的批次（17.5）；簽名與保存錯誤的告警。

### 17.1 在途紀錄

同一個付 gas 的帳戶、同一個 nonce 的所有已簽版本保存在一筆在途紀錄：

| 欄位 | 說明 |
|---|---|
| `nonce` | 這筆交易的 nonce |
| `versions[]` | 每個已簽版本：`hash`、`raw`（原始交易）、手續費（`maxFeePerGas`、`maxPriorityFeePerGas`，或 legacy 的 `gasPrice`）、`signedAt`、`broadcasts[]`。**版本只增不刪** |
| `versions[].broadcasts[]` | 廣播結果的摘要：**每一種分類結果一筆** `{result, count, first, last, error}`（次數、第一次與最後一次的時間、最後一次的節點訊息），依最後一次出現的先後排列，最近的在最後。大小的上限是分類的種數，不隨重送次數增長（U-8）。第四輪之前的紀錄（同一種結果可能有多筆）在下一次記錄時合併 |
| `rejections` | 連續的「其他明確拒絕」次數（節點接受或回 already known 時歸零） |
| `belowMinimum` | 「低於節點最低價格」的累計次數（告警與觀察用） |
| `capAlerted` | 已發出「已達手續費上限」告警（每筆在途紀錄只發一次） |
| `absentSince` | 第一次觀察到「nonce 未用、所有版本都不在交易池」的時間（規則 4 的第一次檢查） |
| `nonceUsedSince` | 第一次觀察到「nonce 已用、所有版本都沒有收據」的時間（規則 5 的寬限起點） |
| `settleBy` | 項目中最早的期限（Unix 秒：結算期限或授權期限）；規則 4 使用，沒有時為 null |

紀錄另有版本號（SDK store 的 `_v`；資料表的 `txRev`），用於比較後寫入（規則 6）。

**「曾被接受」**：任何一個版本的廣播結果出現過 `accepted` 或 `known`。它決定放棄與加價的條件（規則 1、4、7）。
沒有逐次廣播結果的舊資料：SDK 第三輪之前的紀錄依版本的 `status` 轉換（`accepted`→accepted、`underpriced`→replacement-underpriced、
`nonce-used`→nonce-used；`unsent` 與空白不算廣播過）；Gateway 第三輪之前的 `SettlementTx`／`RelayRequest` 列沒有任何結果，
第一版視為**可能已被接受**（一筆 `accepted`，`legacy: true`），所以期限之前不放棄。由舊資料推得的那一筆在之後的記錄中保留 `legacy` 標記。

**舊格式紀錄的期限**（第五輪審查 V-4；審查第五輪後的第 1、2、9 項）：新紀錄建立時一定帶 `settleBy`，所以**沒有 `settleBy` 的紀錄就是舊格式**：
第三輪之前寫入的，或被第四輪的程式存回過、已有 `versions` 但沒有期限的（後者「被接受」的紀錄沒有 `legacy` 標記，不能靠標記辨認）。
曾被接受、又沒有期限的紀錄永遠不會被放棄（規則 4），這個付 gas 的帳戶就不再送新批次——Gateway 的所有結算都停住。所以讀到舊紀錄時先補上期限：
- Gateway 的 `SettlementTx`：所含項目（`SettlementTxItem` 對應的 ticket）的 `settleDeadline` 取最早的；
  `RelayRequest` 以授權的 `validBefore`（第三輪之後一直如此）。
- SDK：紀錄所含**每一張**憑證的 `expiresAt` + 寬限期 + 自行結算時段取最早的。`expiresAt` 先看這次呼叫的證據，找不到再由 `expiresAtOf`
  （provider 從 session store 讀取）補上；寬限期與時段讀自 Vault，讀不到時這一輪不改。只要有一張查不到就不補：用查得到的算出來可能偏晚，
  而且一經保存就不再重算。
- 補不上時：移除所有「被接受」的廣播紀錄（不只是有 `legacy` 標記的），視為**從未被接受**，讓「連續被拒 N 次」的規則可以生效，
  並告警（Gateway：`legacy in-flight tx has no settlement deadline`；SDK：`legacy_inflight_without_deadline`）。
  放棄仍要先確認沒有任何版本在池中；就算判斷錯誤，新批次中已結算的項目也只會被合約以 `ALREADY_SETTLED` 拒絕，不會重複付款。
- 寫入衝突後重新讀到的紀錄也經過同樣的處理。
- 每筆舊紀錄只處理一次：處理後標記 `legacyChecked`，隨下一次寫回保存。補不上期限時移除「被接受」的紀錄只做一次，之後記錄的「被接受」照常採用
  （若每次讀取都再移除一次，這筆就永遠不加價、在池中也不會被放棄，結算又會停住），也不會每一輪都重新查詢項目、重複告警。
補得上期限時，第一次寫回後紀錄就帶有 `settleBy`，之後不再推算。

**一輪**＝收集一次觀察 → 狀態機決定 → 執行動作（可能接連幾個，例如先重送、再依結果加價）→ 寫回紀錄。觀察的順序固定：
nonce（`getTransactionCount(from, "latest")`）→ 各版本的收據（同時查詢）→（狀態機要求時）鏈上時間、各版本是否在交易池
（`eth_getTransactionByHash` 不是 null）、目前的手續費行情。先讀 nonce 再查收據：若 nonce 是被我們自己的某個版本用掉的，查收據時它一定已經上鏈。
鏈上時間只在期限的放棄條件需要時讀；已到手續費上限（不論行情都建立不了新版本）時不讀行情（U-9）。

簽名、保存或重新讀取紀錄的錯誤（逾時、磁碟 I/O；不是比較後寫入的衝突）不拋出：計入 `ioErrors`，這一輪以等待結束，下一輪重試。
已保存的版本不因此遺失；沒保存成功的新版本不廣播（U-7）。

### 17.2 規則

1. **加價的基準是簽過的手續費最高的版本**（不論它是否被節點拒絕）。下一個版本的 maxFee 與 tip 都必須 ≥ 基準 ×（1 + bump%），也 ≥ 目前行情，
   再截到上限（第一版的 `maxFeeMultiplier` 倍）。截到上限後 maxFee 或 tip 達不到基準的 +10%（節點替換交易的最低要求）時不建立新版本，
   並對這筆在途紀錄發出一次「已達手續費上限」告警（`fee_cap_reached`）。新版本一律先保存再廣播（T-1）。
   **只在手續費可能是原因時加價**：有版本曾被接受（在交易池卻沒上鏈），或出現過「低於節點最低價格」，或出現過「替換交易出價過低」。
   最後一種代表池中有另一筆同 nonce、手續費不低於我們的交易佔住（例如節點回了落後的 pending nonce，或共用金鑰的另一筆交易）：
   不加價就永遠取代不了它，只能拖到期限（V-5）。只得到餘額不足、可重試（沒有送達）或其他明確拒絕時不加價——補足餘額後上鏈的仍是原本的手續費，
   不會因為等待期間的計時而推到上限（U-5）。
2. **每一輪重送手續費最高的版本**（同一個版本兩次廣播至少間隔 `rebroadcastMs`，避免公開 RPC 限流）。節點回 `replacement transaction underpriced`
   是正常的（池中已有同一個 nonce、手續費不低於它的交易），不標記、不排除；任何版本都不會被永久排除。
3. **節點回應的分類只在 `txpool.js`**（17.3）。「替換價格不足」與「低於節點最低價格」是兩條不同的規則（T-3）。
4. **放棄**只有在以下全部成立時才可以：
   - nonce 沒有被用掉：`getTransactionCount(latest) ≤ nonce`，而且這一輪所有版本的收據都查得到（收據查詢有錯誤時，nonce 可能讀自落後的節點；U-6）；
   - 沒有任何版本在交易池：相隔至少 `absentRecheckMs` 的兩次檢查，所有版本的 `eth_getTransactionByHash` 都是 null（T-4）；
     這一輪已經廣播過時不判定、也不記下第一次檢查的時間——交易池是在廣播之前觀察的（U-4）；
   - **從未被接受**（所有廣播都被拒或沒有送達）：連續的明確拒絕達到 `maxRejections` 次，或項目中最早的期限只剩 `abandonMarginSeconds` 以內；
     **曾被接受**：項目中最早的期限已過（`chainNow > settleBy`）。被接受過的版本可能仍在別的節點的交易池、之後上鏈，所以期限之前
     不因拒絕次數或期限已近放棄，照常重送與加價；期限過後最早的項目已不可能上鏈，才放棄，由項目的重新預檢依 D22 判定（U-2）。

   放棄時清除在途紀錄並告警，項目在下一輪重新預檢。任何一個版本仍在交易池時不放棄，照常加價。
5. **被取代**（nonce 已用、所有版本都沒有收據）：第一次觀察到時只記下時間並等待；經過至少 `replacedGraceMs`、而且之後一輪再查所有版本的收據仍沒有時，
   才判定被取代。供應商 SDK、Gateway 的結算、Gasless 代送，以及代送出金在 proof 已回收時的結案分支，都用同一個判定（T-5）。
6. **多個行程共用的紀錄以版本號比較後寫入（CAS）**。寫入失敗代表別的行程已更新：重新讀取、重新判定，不依舊的資料行動；新版本保存失敗時不廣播它（T-9）。
7. **每一輪最多建立一個新版本**。加價的計時從「最後一個版本的建立時間」與「第一次被接受的時間」中較晚者起算，等滿 `bumpAfterMs`
   （從未被接受、只出現過低於最低價格或替換交易出價過低時，從最後一個版本的建立時間起算；U-5、V-5）；
   本輪的廣播得到「低於節點最低價格」時可以不等計時立即加價，但最後一個版本本身就是被節點拒絕的加價版本時，仍要等滿 `bumpAfterMs`（T-6）。

### 17.3 節點回應的分類

Base 的節點是 reth（2026-10-29 以公開端點 `https://mainnet.base.org`、`https://sepolia.base.org` 查詢 `web3_clientVersion`，兩者皆為
`reth/v2.5.2-7134be3/x86_64-unknown-linux-gnu/base/v1.5.0`），所以以 reth 的字串為主，同時保留 geth 系（geth、op-geth、Arbitrum nitro）與 anvil 的字串。
每個字串的原文、來源檔案與版本見 `Backend/test/fixtures/node-errors.js`（原始碼位置或 anvil 1.7.1 的實測回應），單元測試逐筆核對分類。

| 類別 | 代表字串 | 處理 |
|---|---|---|
| `accepted` | 廣播成功 | 連續拒絕次數歸零 |
| `retryable` 可重試的連線錯誤 | 連線失敗、逾時、HTTP 429、5xx（ethers 的 `NETWORK_ERROR`、`TIMEOUT`、`SERVER_ERROR`）；geth `out of capacity`、`account limit exceeded`；nitro `sequencer temporarily not available` | 下一輪重試；計入 `rpcErrors`；不計入放棄；不加價（U-5） |
| `known` 已在交易池 | reth／geth `already known`；anvil `transaction already imported` | 視為接受 |
| `nonce-used` nonce 太低 | reth／geth `nonce too low: next nonce N, tx nonce M`；anvil `nonce too low` | 以收據判定（規則 5） |
| `replacement-underpriced` 替換價格不足 | reth／geth／anvil `replacement transaction underpriced` | 正常（規則 2） |
| `below-minimum` 低於節點最低價格 | reth `transaction underpriced`、`transaction priority fee below minimum required priority fee N`、`txpool is full`；geth `transaction underpriced`（交易池已滿且這筆最便宜）、`transaction gas price below minimum: gas tip cap X, minimum needed Y`；anvil 與 nitro sequencer 送交易時的 `max fee per gas less than block base fee`（字串即 geth `core/error.go` 的 `ErrFeeCapTooLow`，reth 同字串） | 依規則 1 立即加價（受規則 7 限制）；計數並告警 |
| `insufficient-funds` 付 gas 的帳戶餘額不足 | reth `insufficient funds for gas * price + value: have B want C`；geth `insufficient funds for gas * price + value: balance B, tx cost C, overshot D`；anvil `Insufficient funds for gas * price + value` | 告警並寫明帳戶與原因；繼續重試；不計入放棄；不加價（U-5） |
| `rejected` 其他明確拒絕 | 例：reth／geth `exceeds block gas limit`；reth `tx fee (X wei) exceeds the configured cap (Y wei)`；geth `tx fee (X ether) exceeds the configured cap (Y ether)`；anvil `intrinsic gas too high -- tx.gas_limit > env.block.gas_limit` | 計入放棄（規則 4） |

- 比對順序：`replacement transaction underpriced` 先於 `transaction underpriced`（後者是前者的子字串）。
- ethers v6 會把部分節點錯誤改包成自己的代碼與訊息（`REPLACEMENT_UNDERPRICED`、`NONCE_EXPIRED`、`INSUFFICIENT_FUNDS`）；分類同時看節點的原始訊息與這些代碼。
- reth 的 `txpool is full` 涵蓋「交易池已滿、這筆被擠掉」與「同一個帳戶的交易太多」。我們每個帳戶同時只有一筆在途，所以歸為價格問題；加價無效時仍受上限與規則 7 約束。
- 無法辨認的錯誤歸為 `rejected`：它只讓放棄的條件之一成立，nonce 未用與「所有版本兩次都不在交易池」仍要同時成立。
- anvil 1.7.1 的替換規則與 geth／reth 不同：只要新版本的 maxFee **嚴格大於**池中同 nonce 的交易就接受，沒有 +10% 的要求
  （`crates/anvil/src/eth/pool/transactions.rs`）。所以「+10% 以內被拒」只能以代理注入 reth／geth 的字串驗證；anvil 的
  `replacement transaction underpriced` 在池中已有不低於它的同 nonce 交易時出現。

### 17.4 狀態機

`txpool.step(record, observation, policy) → { action, record, alerts }`。純函式：同樣的輸入得到同樣的輸出，不讀時鐘、不呼叫 RPC。

observation：`now`、`chainNow`、`nonce`（null 為未知）、找到的收據、所有收據是否都查得到、`pool`（各版本是否在交易池；需要時才有）、
`market`（手續費行情；需要時才有）、本輪廣播的結果、本輪是否已建立新版本。

依序判斷：

1. 任何版本有收據 → `close`。
2. nonce 已用、沒有收據：收據查詢有錯誤 → `wait`；第一次觀察 → 記下 `nonceUsedSince`，`wait`；寬限期滿 → `replaced`。
3. nonce 未用、收據都查得到、這一輪還沒有廣播結果，且規則 4 的第三個條件成立（需要時先要求 `chainNow`）→ 需要 `pool`：
   任何版本在池中 → 清除 `absentSince`；全部不在 → 第一次記下 `absentSince`，已相隔 `absentRecheckMs` → `abandon`。
4. 本輪尚未廣播，且最高版本距上次廣播已滿 `rebroadcastMs` → `rebroadcast`（最高版本）。
5. 加價到期（規則 1、7）→ 已到上限時直接第一次發 `fee_cap_reached` 後 `wait`；否則需要 `market`，算得出新的手續費 → `bump`。
6. 其餘 → `wait`。

`need`：需要額外的觀察（`chainNow`、`pool`、`market`）時回傳，由執行端收集後再呼叫一次。執行端的動作只有 `close`、`replaced`、`abandon`、`rebroadcast`、`bump`、`wait`。

### 17.5 各呼叫端

| | 供應商 SDK | Gateway 結算代送 | Gasless 代送 |
|---|---|---|---|
| 紀錄保存處 | `pendingTx` store（SDK 的 store 以 `_v` 比較後寫入；`provider-settle.js` 為行程內記憶體） | `SettlementTx.txState`（JSON）與 `txRev` | `RelayRequest.txState` 與 `txRev` |
| 加價 | 有（`limits.bumpAfterSeconds`、`feeBumpPercent`、`maxFeeMultiplier`） | 有（`SETTLEMENT_FEE_BUMP_AFTER_MS`、`SETTLEMENT_FEE_BUMP_PERCENT`、`SETTLEMENT_MAX_FEE_MULTIPLIER`） | 無：代送的成本由使用者簽名的手續費支付，gas 價格過高時暫停送出（§13.5） |
| 放棄後 | 項目下一輪重新預檢；這一輪不送新的批次 | 交易標為 `DROPPED`（`error` 註明原因），項目回到 `QUEUED`。送出後等待中被放棄：這一輪不再送任何批次（U-3）。一輪開始時判定上一輪留下的交易被取代、或因期限而被放棄：**只有那一批的項目**這一輪不送，其他項目照常送出（V-6；審查第五輪後的第 7 項：原本整輪不送，期限近的項目要多等一輪）；因節點連續明確拒絕而被放棄（可能是送出者或節點層面的原因）時，這一輪不再送任何批次 | 依「沒有在鏈上生效」處理：嘗試次數加一、清除交易欄位，回到 `QUEUED` 或 `FAILED` |
| 上鏈但執行失敗 | 各項目依事件標記，失敗的項目下一輪重新預檢 | 交易標為 `MINED`（`error: transaction reverted`），項目回到 `QUEUED` 並告警；**這一輪不再送任何批次**（原因可能是系統性的，例如 gas 估計不足）。規則見 `src/workers/revertTracker.js`：同一張憑證在 `SETTLEMENT_REVERT_WINDOW_MS`（3 小時）內第二次出現在失敗的批次中即可疑（以時間判定，Exit 的緊急結算不打斷計數）；可疑的憑證與其他憑證分開，正常批次送完後一批一批以上次的一半大小送出，任何一批失敗就停；已可疑或曾被暫停過的憑證單獨送出仍失敗時，暫停自動重送 `SETTLEMENT_REVERT_HOLD_MS`（2 小時，每次加倍、最多 8 倍）並告警，批次本來就只有 1 筆的第一次失敗不暫停；曾被暫停過的期滿後仍單獨送出，不回到一般批次。每筆交易的批次大小分開記錄；另有交易仍在途時也會記錄這次失敗。已不在佇列的憑證不再追蹤。狀態只存在行程內（V-7；審查第五輪後的第 3～6 項） | 依收據判定（`gasSpent`） |
| 簽名或保存失敗 | 結果帶 `ioErrors`、`ioError`；`autoSettle` 告警 `self-settle: io_errors`（每個行程每 5 分鐘最多一次） | 告警 `could not sign or save the in-flight tx`（附原因；依類別節流） | 告警 `could not sign or save the relay transaction record`（同左）（V-9） |
| 被取代後 | 項目下一輪重新預檢 | `DROPPED`，項目回到 `QUEUED` | 清除交易欄位、回到 `QUEUED`；出金的 proof 已回收時以 `EXPIRED` 結案並退回免費名額 |
| 其他參數 | `limits.maxRejections`、`abandonMarginSeconds`、`replacedGraceMs`、`absentRecheckMs`、`rebroadcastMs` | `SETTLEMENT_MAX_REJECTIONS`、`SETTLEMENT_ABANDON_MARGIN_SECONDS`、`SETTLEMENT_REPLACED_GRACE_MS`、`SETTLEMENT_ABSENT_RECHECK_MS`、`SETTLEMENT_REBROADCAST_MS` | `GASLESS_MAX_REJECTIONS`、`GASLESS_ABANDON_MARGIN_SECONDS`、`GASLESS_REPLACED_GRACE_MS`、`GASLESS_ABSENT_RECHECK_MS`、`GASLESS_REBROADCAST_MS` |

不論哪一種結果，資金都只依鏈上判定：結算以 `macaroonId` 去重（`ALREADY_SETTLED`），代送的授權與出金 nonce 在鏈上只能使用一次。
放棄或被取代的版本即使之後在別的節點上鏈，也只會讓重送的項目被略過，不會重複扣款或入帳。

## 18. x402 互通（D23，2026-11-19）

本專案採用 x402 v2 的傳輸格式與 facilitator 介面（`/x402/supported`、`/x402/verify`、`/x402/settle`），支援兩個 scheme：

| scheme | 款項路徑 | 規格 |
|--------|----------|------|
| `settle402-batch`（本專案；舊名 `batch-settlement` 在過渡期仍接受） | Vault 帳戶加鏈下圈存，之後逐筆結算上鏈（§3～§9） | [x402_scheme_settle402_batch.md](x402_scheme_settle402_batch.md) |
| `exact`（x402 標準，`assetTransferMethod = eip3009`） | 付款人錢包直接轉給 `payTo`，不經過 Vault；Gateway 的代送者付 gas | coinbase/x402 `specs/schemes/exact/scheme_exact_evm.md`；本專案的規則見[介面設計 §10.4](X402_Interface_Design.md) |

`exact` 的信任與範圍：

- 代送者（`GASLESS_RELAYER_KEY`，未設定時為 `SETTLEMENT_POSTER_KEY`）沒有任何 Vault 角色；不使用 `PaymentGateway`，`ROLE_PAYMENT_GATEWAY` 仍不授予（D10）。
- 收款方、金額、期限與 nonce 都在付款人的簽名內，代送者不能更改。同一份授權在鏈上只能使用一次（EIP-3009 nonce），Gateway 以 `(chainId, kind, account, authNonce)` 唯一鍵保證只建立一筆代送。
- `exact` 不寫 Vault 帳本、沒有 Exit 與爭議保障；與 `settle402-batch` 的資金完全分開。
- 只支援 EOA 簽名（D12）與部署鏈的 USDC（D9）。
- Gateway 不收手續費，以金額上下限、付款人與 IP 限流、每日筆數預算（`RelayBudget`，kind = EXACT）與 gas 價格上限限制濫用。

### 18.1 委派簽名對第三方驗證者的破壞性變更（支出委託）

`settle402-batch` 的 `payload.signature` 原本一定是 `authorization.user` 簽的（驗證規則：還原出的簽名者必須等於 `user`）。支出委託（§5.1）之後，簽名者也可以是 Vault 上登記給 `user` 的**委派金鑰**。
這對第三方的資源伺服器、facilitator 與其他驗證者是破壞性變更：

- **沒有更新的驗證者**會把委派簽名的憑證判為 `invalid_user_signature` 而拒絕。這是安全的失敗方向，不會誤收；不更新也不會有資金風險，只是接不到委託模式的付款。
- **不可以只放寬「簽名者 ≠ user」**：還原簽名永遠會得出某個地址，任何人隨便簽的憑證都會通過。必須讀鏈確認簽名者就是已登記的委派金鑰（`Vault.getDelegateMandate(簽名者) ≠ 0`）、委託屬於 `user`，
  並依 §5.1 的順序檢查單張上限、期限、撤銷界線與剩餘額度（原因碼 11、12、16、14、15）。
- **402 宣告**：`accepts[].extra.delegatedSigners: true` 表示「這個供應商接受委派簽名」。代理只對有宣告的供應商開委託憑證；沒宣告的供應商不需要任何改動，也不會收到委託憑證。

第三方更新步驟：

1. 決定要不要支援。不支援就不改、不宣告。
2. 支援時，把驗證規則的第 5 步（[scheme 規格](x402_scheme_settle402_batch.md) C 節）改為：簽名者是 `user` 或已登記的委派金鑰；後者要通過上述鏈上檢查。驗證結果的 `payer` 一律是 `auth.user`（被扣款的帳戶），另外保存 `signer`。
3. 會話協議（§15）：`SessionKey` 的簽名者要等於憑證的簽名者，不是 `payer`。
4. 結算（§5）：原因碼表增加 11～16；13 是暫時性，其餘永久（重送也不會成功）。供應商側的證據包與 `SettlementItem` 的格式不變。
5. 讀鏈只是輔助判斷：額度與撤銷在驗證之後可能改變，真正的保證是 Gateway 的附署；結算失敗的損失依 D22 由供應商承擔。

參考實作：`Backend/sdk/common/credential.js` 的 `verifyPaymentPayload(…, { delegation: "allow" })` 與 `checkOnChain`、`Backend/sdk/provider` 的 `delegatedSigners` 選項、`Backend/scripts/provider-verify.js --allow-delegated`；
Gateway 的 `/x402/verify` 對委託憑證另驗委託與撤銷，回傳的 `payer` 是 `auth.user`，並加上 `signer` 欄位。
