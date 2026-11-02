# 程式審查報告：前端、後端、鏈端（2026-10-27）

> 範圍：`frontend/`、`Backend/`、`foundry/` 的現行程式（基準 commit `aeaf7e9`，三個目錄自此未變動）。
> 方法：每層各跑一次 `/code-review`，抓功能性缺陷；另由唯讀子代理拿文件、規格、TODO、介面文案逐項比對程式，找出「未兌現的承諾」。
> 本報告只做閱讀與記錄：**沒有修改產品程式，沒有執行 build、測試、部署或交易**。並行競態與攻擊情境是依程式推論，沒有寫測試重現。

## 0. 讀法

- **嚴重度**：高（資金短付、退路失效，或在已揭露的威脅模型下可造成損失）／中（功能錯誤、風控可被繞過、需人工介入）／低（邊界情況、可觀測性、維護性）。
- **核對**：「已核對」代表本次我親自讀過對應程式並確認推論成立；「未核對」代表來自審查代理，邏輯合理但我沒有逐行驗證。
- **承諾類別**：(a) 文件或勾選宣稱完成，但程式沒有實作；(b) 部分實作，或文件寫的保證比程式強；(c) 文件已明列為待辦或限制（簡列）。
- 路徑都相對於 repo 根目錄；行號以基準 commit 為準。

## 1. 總覽

| 層 | 功能性缺陷（高／中／低） | 未兌現承諾（a／b／c） | 最優先 |
|---|---|---|---|
| 鏈端 | 2／4／6 | 0／8／6 | C-1、C-2 Exit 短付；C-3、C-4 雙簽補償失效 |
| 後端 | 1／6／3 | 1／7／6 | B-1 離線自行結算無批次上限；BP-1 對帳差異不阻擋簽發；B-2 曝險上限競態 |
| 前端 | 1／6／2 | 4／6／8 | F-1 Zap 不核對最低產出；FP-1 證據匯出檔無法用於離線結算；FP-2 Gateway 停機時無法 Exit |

跨層共通主題：**Gateway 失聯時的資金退路**是 AGENTS.md 的核心承諾，但目前有好幾處斷點：C-1／C-2（Exit 短付）、B-1（自行結算批次過大）、FP-1（匯出格式不相容）、FP-2（網站無法在沒有 `/meta` 時操作 Exit）、F-7（備份漏掉 SENDING 憑證）。

---

## 2. 鏈端（`foundry/`）

### 2.1 功能性缺陷

| # | 嚴重度 | 位置 | 問題 | 失敗情境 | 核對 |
|---|---|---|---|---|---|
| C-1 | 高 | `foundry/src/ExitManager.sol:146`、`:174` | 挑戰會同時扣減 `exitReq.claimable` 與 `free`（`available − challengedTotal`），已挑戰金額被扣兩次，部分 Exit 因此短付 | 餘額 100，`requestExit(50)`，被挑戰一筆 maxCap 30。`claimable = 20`，`free = 70`，實付 20；正確應為 `min(50, 100−30) = 50`。差額留在 Vault，但要取回得再走一次完整的 Exit 窗口。現有測試只涵蓋 `requestExit(全部餘額)`，所以沒抓到 | 已核對 |
| C-2 | 高 | `foundry/src/ExitManager.sol:174` | 被挑戰的圈存在領取前上鏈結算後，`_challengedTotal` 仍保留其 maxCap，已結算的債務被重複扣除 | 餘額 100，`requestExit(100)`，挑戰 30（claimable 70）。供應商在 `claimableAt` 前結算 30，餘額剩 70。`free = 70 − 30 = 40`，實付 40；應付 70。修法方向：每次 Exit 保存被挑戰的 macaroonId 與上限，領取時逐筆檢查 `isSettled`。註：規格 §3 的公式本身就是 `min(claimable, 可用餘額 − 已挑戰總額)`，因此規格也需要一併修正 | 已核對 |
| C-3 | 中 | `foundry/src/Dispute.sol:307`、`:323` | 憑證還沒上鏈時就呼叫 `slashEquivocation`，仍會把（macaroonId, provider）標為已罰；補償回傳 0，之後無法再申請 | 供應商對同一憑證簽 1 與 10 USDC 兩份回報，有人搶先舉證：質押被罰，補償為 0。供應商接著在階段二自行送出 10 USDC 的結算，再次舉證會 revert `AlreadyPunished`，使用者永遠拿不回 9 USDC。供應商本人或惡意第三方都能刻意先觸發 | 已核對 |
| C-4 | 中 | `foundry/src/Dispute.sol:326` | 只要該憑證曾有爭議，雙簽補償就永久為 0，即使爭議以駁回或逾時結案、一毛沒退 | 爭議以 `resolveByTimeout` 結案、不退款（D1）。使用者之後才找到供應商簽的另一份 1 USDC 回報，舉證時因 `_macaroonToDispute` 非零而拿不到 9 USDC 補償 | 已核對 |
| C-5 | 中 | `foundry/src/Solver.sol:173` | 鏈上不阻止白名單 Solver 在 Circle 證明已出後才墊付；它可以搶在使用者的 `settle` 前送出，賺走價差與未用完的 maxFee | 使用者送出 `settle`，Solver 在 mempool 看到後搶先 `fulfillIntent`。使用者實收由 `(amount − feeExecuted) − 平台費` 變成 `amount − maxFee − 平台費 − 價差`。「證明已出就不墊付」只是 solverBot 的鏈下政策。**規格 §12.8 已揭露**（使用者不能拒絕墊付），列入是因為影響實收 | 未核對 |
| C-6 | 低 | `foundry/src/Dispute.sol:259`；`foundry/src/Registry.sol:210` | `_close` 先用質押補足退款，再罰沒；罰沒上限以已扣減的質押計算，`REFUND_AND_SLASH` 可能 revert | 質押 100、上限 50%，退款 80（供應商餘額 0）、罰沒 50：補償後質押剩 20，上限 10，`slash(50)` revert，整筆裁決失敗。仲裁者可以改用較小的罰沒額重送；質押被補償用光時，任何罰沒都會失敗 | 已核對 |
| C-7 | 低 | `foundry/src/Vault.sol:247` | 代送出金的同意只檢查「不太舊」，不拒絕未來時間戳，也沒有綁定 proof nonce | 帳戶簽 `WithdrawRequest{timestamp: 一年後}`，這份同意在一年內都有效，且可以搭配多張同額 proof 重複使用。款項仍只會付給帳戶本人，也仍需出金簽署者的 proof；但這違反規格 §13.3「只在簽名後 2 小時內有效」。缺少 `requestTimestamp <= block.timestamp` 的檢查 | 已核對 |
| C-8 | 低 | `foundry/src/Vault.sol:326`；`executeDisputeRefund` | 結算手續費進國庫，但爭議退款以結算總額向供應商追討，供應商要多賠一筆從未收到的手續費 | `settlementFeeBps = 1000`、結算 10 USDC：供應商實收 9、國庫 1。全額退款時向供應商收 10，國庫的 1 不退。目前測試網費率是 0，屬設計問題 | 未核對 |
| C-9 | 低 | `foundry/src/ExitManager.sol:282`；`foundry/src/lib/X402Types.sol` | 挑戰迴圈每筆都重複對常數做外部呼叫（`SETTLEMENT_GRACE()`、`SELF_SETTLE_WINDOW()`）；結算每筆重算 3 次 domain separator | 批次路徑多花 gas；D19 的批次大小是依 gas 實測決定的 | 未核對 |
| C-10 | 低 | `foundry/src/Vault.sol:186` 起 | `userWithdraw`、`providerWithdraw`、`userWithdrawFor`、`providerWithdrawFor` 四份幾乎相同 | 之後改出金檢查時需要同步改四處，容易漂移 | 未核對 |
| C-11 | 低 | `foundry/src/Dispute.sol:157` | 註解寫「保證金不足時整筆 revert（使用者需先入金）」，實際是從**錢包** `safeTransferFrom` 收取 | 依註解先把錢入 Vault 的整合者，`openDispute` 會 revert | 未核對 |
| C-12 | 中 | `foundry/.gitignore:24`、`foundry/.gitmodules`、`foundry/.github/workflows/test.yml` | OpenZeppelin upgradeable 被 gitignore、不是 submodule、`foundry.lock` 也沒有；CI 沒有安裝步驟 | 全新 clone 與 CI 的 `forge build` 都會失敗；OZ 版本沒有釘住，§4「low-s、65 bytes」依賴的 `tryRecover` 行為也無法確認 | 已核對 |

### 2.2 未兌現承諾

已核對、確認相符，不列入：§2 參數表、§5 原因碼 1～10、D1～D5、D13～D16、§6.1～6.3、Router 不可升級／無 owner／nonce 綁定、Solver 的 intentId 與實收嚴格相等、部署 manifest 中兩個停用角色讀回為零地址。

| # | 類別 | 承諾來源 | 承諾內容 | 實際狀況 | 影響 |
|---|---|---|---|---|---|
| CP-1 | b | `Backend/docs/Protocol_Spec_v3.md:16`；`foundry/src/Vault.sol:23-25`；`foundry/src/interface/IExitManager.sol:9` | owner「不能暫停逐筆結算或 Exit」 | 只有 `pause()` 做到這點。owner 不必升級也有兩種方法達到相同效果：`setAuthorizedContract(ROLE_EXIT, 0)`（`Vault.sol:471`），之後 `finalizeExit` 全部 revert；或新增附署者後撤銷舊的（`:484`、`:494`），所有未結算圈存以原因碼 6 被拒，Exit 挑戰也失效 | 「不能做」欄寫得比合約實際能保證的強。D17 揭露了「可即時取走資金」，但這張表給人另一種印象 |
| CP-2 | b | `foundry/src/Vault.sol:26-27` | 「沒有任何角色可以在缺少使用者簽名的情況下把使用者餘額轉給他人」 | 角色指派不受限制（`:471`）。owner 可以把 `ROLE_PAYMENT_GATEWAY` 或 `ROLE_DISPUTE` 交給 EOA，用 `debitUserToTreasury`（`:437`）或 `executeDisputeRefund`（`:352`）搬走餘額，再 `withdrawTreasury`。Registry `setVault`（`Registry.sol:267`）換成假 Vault 也能取走質押 | 只在 owner 誠實的前提下成立；註解應寫明這個前提 |
| CP-3 | b | `Protocol_Spec_v3.md:100-101`；`TODO.md:346`（SC-02 已勾） | 撤銷舊附署金鑰前，須等它附署的憑證都過 `settleDeadline`，且相關 Exit 挑戰已結束 | `revokeAttestationSigner` 只檢查「不是目前的金鑰」（`Vault.sol:494-498`），沒有等待期或義務追蹤；SC-02 驗收（`TODO.md:348`）與輪替演練（`:516`）未完成 | 只靠操作程序維持。提早撤銷會讓已賺到、尚未上鏈的款項無法結算 |
| CP-4 | b | `foundry/src/ExitManager.sol:20`；`Protocol_Spec_v3.md:72` | Exit 前簽發的憑證，`settleDeadline ≤ requestedAt + 1h + 4h` | 鏈上不檢查 `MAX_MACAROON_TTL`：`LockAuthorization` 沒有簽發時間欄位，`_trySettle` 只檢查截止時間（`Vault.sol:299-300`） | Exit 的時序論證依賴 Gateway 遵守 TTL；使用者簽過 `expiresAt` 很遠的授權時，那筆 maxCap 會被一再挑戰 |
| CP-5 | b | `Protocol_Spec_v3.md:12`、`:161` | 供應商是已質押 EOA；雙簽「可被任何人舉證罰沒」並補償使用者 | `_trySettle` 不查 Registry，未註冊的地址也能收款；`slashEquivocation` 在補償之前就檢查 `isRegistered`，不符即 revert（`Dispute.sol:303`）；`completeUnstake` 會刪除註冊資料（`Registry.sol:189`） | 未註冊或已解質押的供應商雙簽時，不但不會被罰，連用他自己 Vault 餘額補償使用者的路徑也被擋住 |
| CP-6 | b | `Protocol_Spec_v3.md:161-162` | 鏈上紀錄金額「等於兩者中較大者」時，補償差額 | 程式碼的條件是 `rec.amount > lower` 就補償（`Dispute.sol:326-328`），比規格寬 | 規格與程式不一致，需要統一 |
| CP-7 | b | `Protocol_Spec_v3.md:298` | `hookData` 無效時，改記給 `messageSender`，款項「不會因此卡住」 | `messageSender` 為零或不是 EVM 地址時 revert `Solver__NoBeneficiary`（`Solver.sol:399`） | 目前只啟用 EVM 的 domain 0，所以實際上碰不到；未來接非 EVM 來源鏈時款項會卡住 |
| CP-8 | b | `foundry/script/Deploy.s.sol:38` | 部署後「讀回全部角色與參數並 require」 | `_verify` 沒有檢查 `maxSlashBps`；manifest 寫入的是環境變數值，不是讀回值（`:189`）；也沒有 ABI 版本（`TODO.md:90` 未勾） | 部署證據不完整 |
| CP-9 | c | `Protocol_Spec_v3.md:30`；`Deploy.s.sol:86-88` | `evidencePeriod` 預設 2 天、`MIN_STAKE` 預設 100 USDC | 測試網實際是 1 天、10 USDC（`deployments/84532.json`，由 `Backend/scripts/testnet/deploy.js:63` 設定，有註明） | 對外描述時需要說明 |
| CP-10 | c | AGENTS D17；`TODO.md:508` | 主網 timelock 延遲 ≥ Exit 窗口 + 寬限期 | 沒有 timelock；`_authorizeUpgrade` 都是 `onlyOwner`；部署腳本不限制鏈，也不檢查 owner 是否為 timelock | 主網的阻擋項；腳本擋不住誤部署到主網 |
| CP-11 | c | AGENTS D21；`TODO.md:133` | UUPS 升級須先通過 storage layout 門檻 | `scripts/check-storage-layout.js` 只能手動執行，`foundry/.github/workflows/test.yml` 沒有跑它；沒有核心合約的升級腳本（`upgradeToAndCall` 只在 `SolverSecurity.t.sol:330` 對 Solver 測過） | 工具存在，但還沒有實際生效的升級閘門 |
| CP-12 | c | `foundry/src/PaymentGateway.sol:12-15` | 「ERC-4337 Gas 代付（預留介面）」 | 與修訂後的 D10 衝突；Vault 仍保留 `creditUser`、`creditTreasury`、`debitUserToTreasury` 等停用入口；SC-06「歷史義務盤點」（`TODO.md:139`）未完成 | 註解過時；這些停用入口只靠 owner 不授予角色 |
| CP-13 | c | `foundry/src/interface/IDispute.sol:24`、`:26` | `OPENED`、`ARBITRATION` 為保留狀態 | 合約從未寫入；後端 `Backend/src/api/routes/index.js:499` 仍把它們算作進行中 | 死值，無害 |
| CP-14 | c | `foundry.toml` 的 remappings | 建置可以重現 | 見 C-12 | — |

---

## 3. 後端（`Backend/`）

### 3.1 功能性缺陷

| # | 嚴重度 | 位置 | 問題 | 失敗情境 | 核對 |
|---|---|---|---|---|---|
| B-1 | 高 | `Backend/sdk/provider/settle.js:88` | `selfSettle` 把所有到期項目放進同一筆 `postSettlement`，沒有批次上限（Gateway 有 `SETTLEMENT_BATCH_SIZE`，每筆約 78k gas） | Gateway 長時間停機後，供應商累積約 500 筆待結算，`autoSettle` 一次送出約 39M gas，超過區塊 gas 上限；每次重試都失敗，全部過期後標為 LAPSED，收入全數損失。這正好發生在離線退路要保護的情境 | 已核對 |
| B-2 | 中 | `Backend/src/api/services/guards.js:52`；`Backend/src/api/services/issuanceService.js:233-237` | 供應商曝險上限（D6）在 READ COMMITTED 下做 SUM，沒有鎖供應商；交易只鎖使用者帳戶 | 質押 10 × 倍數 10 = 上限 100，已曝險 90。使用者 A、B 同時各簽發 10：兩邊都讀到 90，都通過，曝險變成 110。並行的使用者越多，超出越多 | 已核對 |
| B-3 | 中 | `Backend/src/indexer/index.js:162` | `handleReorg` 把 `getBlock` 回傳 null（節點落後或負載平衡）當成雜湊不符，觸發重組流程 | RPC 對最後索引的區塊回 null 時，Indexer 會找共同祖先並撤銷之後所有已套用事件。祖先也找不到、且保存範圍涵蓋 `startBlock` 時，會撤銷到起點。重新掃描後可以恢復（opKey 帶世代），但期間餘額會倒退、簽發被阻擋。這是把「未知」當成了「事實」 | 已核對 |
| B-4 | 中 | `Backend/sdk/provider/index.js:636` | reporter 的 `setInterval` 沒有防止重入；`selfSettle` 等 `sent.wait()` 沒有逾時；claim 300 秒後過期就會被下一輪重新認領 | 自行結算交易在 mempool 卡超過 5 分鐘時，下一輪又送一次同樣的項目，浪費 gas，待處理的輪次會越積越多 | 未核對 |
| B-5 | 中 | `Backend/src/workers/expiryCron.js:118`；同型：`Backend/src/workers/reclaimCron.js:63` | 到期掃描固定取最早的 200 筆；已在鏈上結算的列只會被略過、不改狀態，於是永遠佔住批次前端 | 200 筆 LOCKED 憑證的結算事件成了死信或尚未索引，之後每輪都選到同樣 200 筆，後面的憑證永遠不會 EXPIRED／VOID，使用者的圈存不會釋放。reclaim 也一樣 | 已核對（程式形狀） |
| B-6 | 中 | `Backend/sdk/provider/store.js:111` | 清除過期鎖檔不是原子操作：兩個等待者都看到過期鎖並各自 unlink，第二個會刪掉第一個剛取得的鎖 | 兩者同時進入臨界區，在同一版本上寫入，其中一筆更新遺失。store 是「同一張憑證只簽一份回報」的唯一保證；這個保證被破壞時，可能簽出可被罰沒的雙簽（規格 §15） | 已核對 |
| B-7 | 中 | `Backend/sdk/provider/index.js:540` | `close()` 無條件寫回 REPORTED／SELF_SETTLE，可能蓋掉另一個行程剛寫的終態 SETTLED_ONCHAIN／LAPSED | 共用同一個 FileStore 的兩個行程：B 已標記結算完成，A 的重試把狀態改回 SELF_SETTLE，重新進入自動結算迴圈 | 未核對 |
| B-8 | 低 | `Backend/src/workers/reconciliation.js:34` | 對帳以 `scannedBlock` 的鏈上餘額比對帳戶列，但 Indexer 是逐事件提交、最後才推進 `scannedBlock`，快照可能已包含之後區塊的事件 | 產生誤報的 `RECONCILIATION_MISMATCH` 與 `consistent=false`（只影響告警，不影響帳本） | 未核對 |
| B-9 | 低 | `Backend/src/gasless/service.js:354` | 全體每日免費代送出金上限只在請求帳戶的列鎖下計數 | 並行的不同帳戶全部通過，Gateway 付出超過預算的 gas | 未核對 |
| B-10 | 低 | `Backend/src/gasless/service.js:283` | FAILED 請求重新送件時回到 QUEUED，不經 `maxPendingPerAccount` 檢查與 advisory lock | 單一帳戶可累積遠超上限的待處理請求 | 未核對 |

### 3.2 未兌現承諾

已核對、確認相符，不列入：§7 每個 opKey（含 posted／conflict／void／exit／bond／dispute-refund／revert）、§8 CANCELLED／VOID、§9 逐筆 `staticCall` 與 Exit 帳戶優先、§10 `/meta` 各欄位與死信帳戶阻擋、§13 手續費下限／有效期／排隊上限／gas 價格上限、§15、§16 的 SDK（且 SDK 不引用 `src/`）、D20 不降級為 `latest`。

| # | 類別 | 承諾來源 | 承諾內容 | 實際狀況 | 影響 |
|---|---|---|---|---|---|
| BP-1 | **a** | `TODO.md:277`（BE-12 驗收已勾）；AGENTS「涉及不確定餘額的資金操作須停止」 | 對帳的「未知差異會告警並阻擋不安全操作」 | `Backend/src/workers/reconciliation.js:9-11`、`:107-119`：鏈上與 PG 不符時「只告警與記錄」；`guards.js:15-24` 只在 `available<0` 或有死信時阻擋；全專案沒有讀取 `RECONCILIATION_MISMATCH` 的地方 | 帳本高於鏈上、但仍為正數時，簽發照常進行，Gateway 可能為鏈上不存在的資金附署圈存，風險轉給供應商。出金另有鏈上餘額檢查，不受影響。**已核對** |
| BP-2 | b | `Backend/docs/Runbook_v3_Cutover.md:162-163`；`Backend/docs/Gateway_interface.yaml:878` | `/admin/metrics` 提供 `lastReconciliation` | 讀的是 API 行程的記憶體變數（`routes/index.js:1074`），但定期對帳在 worker 行程執行 | 監控通常看到 `null` |
| BP-3 | b | 規格 §2:38；D6；`TODO.md:392` | 供應商曝險 ≤ 質押 × 倍數 | 見 B-2；全體每日代送上限同樣有競態（B-9） | 上限可被並行請求突破 |
| BP-4 | b | 規格 §7:197 | Exit 放款不足時「保留負值並告警」 | `indexer/handlers.js:429-435` 只記分錄、沒有告警；要等 10 分鐘一次的對帳才寫 log | 事件發生當下沒有告警 |
| BP-5 | b | `TODO.md:313`（BE-10 已勾） | 「以驗證後身份作限流，避免可偽造地址繞過」 | `api/middlewares/index.js:77-91` 用的是**未驗證**的地址，加上來源 IP 的總量上限，註解（`:87`）自己承認 | 是緩解，不是驗證後身份限流；換地址仍會換到新的限流桶 |
| BP-6 | b | 規格 §7:204、§12.6「第十次告警」；`TODO.md:534`（已勾「設定明確告警與恢復條件」） | 告警 | 所有告警都是 `console.error` 的 JSON（`workers/loop.js:8-12`）；出金門檻的滑動窗放在行程記憶體（`signer/index.js:27-28`），重啟歸零、多實例不共享、不阻擋出金；治理事件沒有讀取 API。`IMPLEMENTATION_PROGRESS.md:152` 已部分揭露 | 「告警」沒有實際接收端，勾選的措辭比實作強 |
| BP-7 | b | 規格 §3:79（`INDEXER_STALE_MS`）、§10 | `/meta` 狀態與停止簽發使用同一套停滯語意 | `indexer/status.js:46` 用 `max(30000, pollMs×10)`；`guards.js:30-35` 用 `config.indexer.staleMs`（預設 60000） | `/meta` 可能顯示 synced，但資金操作回 `SYNC_DEGRADED`，或反過來。**已核對** |
| BP-8 | b | 規格 §10:241 | 死信涉及的地址停止簽發與出金 | Vault 以外合約的事件解碼失敗時 `accounts=[]`（`indexer/index.js:83-88`），不阻擋任何帳戶 | 例如 ExitManager ABI 不符時，ExitRequested 進死信，Gateway 看不到這筆 Exit、繼續簽發；只在 ABI 錯誤時發生 |
| BP-9 | c | 規格 §4:100-101；`TODO.md:516` | 附署者輪替與義務盤點 | 只支援單一 `ATTESTATION_SIGNER_KEY`（`signer/index.js:31`），沒有工具 | 同 CP-3 |
| BP-10 | c | `Backend/.env.example:43`；BE-13 | KMS／HSM | 私鑰放在環境變數 | 主網門檻 |
| BP-11 | c | `TODO.md:323` | Exit 挑戰交易保存重試狀態與 tx hash | `exitChallenger.js:83-90` 直接送出並等待，沒有採用 §9「先保存再廣播」 | 回應遺失時可能重送 |
| BP-12 | c | `TODO.md:526`（BE-14） | 積壓量、最老時間、速率、失敗原因的 metrics | `/admin/metrics` 只有數量與總額 | 可觀測性 |
| BP-13 | c | `TODO.md:302`；`IMPLEMENTATION_PROGRESS.md:153` | x402 綁定 resource、對照正式規格 | `_x402Verify`（`routes/index.js:735-797`）沒有綁定 resource，用自訂的 batch-settlement scheme | 不能宣稱標準相容 |
| BP-14 | c | `Gateway_interface.yaml:397`、`:616-621` | `/x402/external-pay`、`openapiSpec` | 前者固定回 501（`routes/index.js:849-857`），後者固定為 `null`（`:506`）；文件已標明 | — |

另有整理項（不影響功能）：`Backend/package.json` 的 `main` 指向不存在的 `index.js`、沒有固定 Node 版本、`pino` 與 `ws` 未被引用；`prisma/schema.prisma` 的檔頭仍寫 v2，v2 舊表仍在；`npm test` 不含整合測試。

---

## 4. 前端（`frontend/`）

### 4.1 功能性缺陷

前端已經把 Gateway 視為不完全可信（送出前會在鏈上核對合約位址），以下高、中嚴重度的判斷沿用這個威脅模型。

| # | 嚴重度 | 位置 | 問題 | 失敗情境 | 核對 |
|---|---|---|---|---|---|
| F-1 | 高 | `frontend/js/components/deposit/ZapDeposit.tsx:101` | Zap 直接把 Gateway 報價的 `minUsdcOut`、`swaps[]`、`value` 送進 `zapAndDeposit`：不核對 `minUsdcOut` 與 `amountOut`、使用者選的滑價，不檢查 `swaps.length === 1`，也不檢查 ETH 的 `value` | 被入侵或被中間人竄改的 Gateway 回傳 `minUsdcOut = 1`：Router 唯一的滑價保護失效，交易可被三明治攻擊吃掉幾乎全部價值。ETH 輸入時，報價放兩筆相同 swap、`value = 2 × amountIn`，可以通過 `swaps.some(...)` 檢查，使用者付出兩倍的 ETH | 已核對 |
| F-2 | 中 | `frontend/libs/onchain.ts:96` | DepositRouter 位址（Gasless、Zap）只來自 Gateway 設定，只用 Router 自己的 `vault()`、`usdc()`、`depositNonce()` 驗證，而任何合約都能偽造這些回傳值 | 惡意 Router 回傳真的 Vault／USDC 並照算 nonce，使用者簽下 `to = 假 Router` 的 EIP-3009 授權，款項被直接拿走。BACKLOG FE-REQ-05／FIX-05 已列「釘選位址」待辦 | 未核對 |
| F-3 | 中 | `frontend/libs/hooks/useAuthQuery.ts:21`；`frontend/js/components/withdraw/WithdrawView.tsx:171` | `requestTimestamp(serverTime, null, now)` 的 `fetchedAtMs` 寫死為 null，伺服器時間補償永遠不會生效；出金頁直接用 `Date.now()` | 電腦時鐘偏差超過 300 秒時，證據下載一律 UNAUTHORIZED、出金一律 INVALID_SIGNATURE，但其實 `/meta.serverTime` 可以用來校正 | 已核對 |
| F-4 | 中 | `frontend/js/components/provider-dashboard/EvidenceExportView.tsx:83` | 整批匯出：最多 200 頁、超過時不警告；連續請求撞到每分鐘 60 次的限流，任何錯誤都讓整次匯出作廢；以 offset 分頁、但資料集在匯出期間會變動 | 4,000 張憑證的供應商在第 61 頁收到 429，整個檔案沒有存下來；超過 10,000 張時檔案看似完整卻缺資料；狀態在匯出途中改變時會靜默漏掉一張 | 未核對 |
| F-5 | 中 | `frontend/js/components/withdraw/WithdrawView.tsx:92` | 代送回報 CONFIRMED 後，用公開 RPC 的 `getTransactionReceipt` 查收據；公開節點還沒看到交易時會拋錯 | 實際已成功出金，畫面卻顯示失敗，留下過時的「未送出 proof」卡片。改用 `waitForTransactionReceipt` 可以避免 | 未核對 |
| F-6 | 中 | `frontend/libs/pending-withdraw.ts:187` | 未送出 proof 的本機鍵只含 chainId、vault、account，不含角色或 withdrawalId，新的 proof 會覆蓋舊的 | 先以使用者身分取得 proof 沒送出，再以供應商身分申請，第一張的續接紀錄被覆蓋，金額卡在 WITHDRAW_PENDING 直到到期回收。代送逾時後也會顯示「自行送出」，誘使使用者重複送出 | 未核對 |
| F-7 | 中 | `frontend/js/components/provider-dashboard/EvidenceExportView.tsx:33` | 「等待上鏈」篩選只送 `onChainStatus=QUEUED`，漏掉 SENDING（交易在途或結果未知）的憑證，而這些正是 Gateway 停機時風險最高的 | Gateway 在結算交易在途時崩潰，供應商備份「等待上鏈」，檔案裡沒有這些憑證；交易最終沒上鏈時，自行結算時段內就沒有證據可用 | 未核對 |
| F-8 | 低 | `frontend/js/components/exit/ExitView.tsx:203` | 進度條以目前的 `getExitWindow()` 計算，而不是這次 Exit 固定的 `claimableAt − requestedAt` | owner 調整挑戰期後，進度條與實際可領取時間不一致 | 未核對 |
| F-9 | 低 | `frontend/js/components/deposit/GaslessDeposit.tsx:137` | 代送狀態的輪詢迴圈從 `WithdrawView.waitRelay` 複製而來，`same`、`sleep` 又在 ZapDeposit 重複 | 終態處理與逾時已經開始不一致，修一份不會修到另一份 | 未核對 |

### 4.2 未兌現承諾

| # | 類別 | 承諾來源 | 承諾內容 | 實際狀況 | 影響 |
|---|---|---|---|---|---|
| FP-1 | **a** | `frontend/js/components/provider-dashboard/EvidenceExportView.tsx:6-7`；`frontend/docs/REDESIGN_2026-10.md` §7.3；AGENTS「離線結算證據須能獨立提交」 | 整批匯出的證據檔可在 Gateway 停機後拿來自行結算 | 匯出格式是 `{format, …, items:[…]}`（`EvidenceExportView.tsx:87-96`），但 `Backend/scripts/provider-settle.js:46-47` 只認陣列或 `{data:[…]}`，會把整個外層物件當成一份證據，之後 `sdk/provider/settle.js:68` 讀 `e.authorization.expiresAt` 時拋出 TypeError。單張下載不受影響 | **高**：前端唯一的整批備份無法交給指定的離線結算工具使用。**已核對** |
| FP-2 | b | `frontend/lang/home.ts:35`（「Gateway 停擺時仍可自行結算或 Exit 取回資金」）；`frontend/js/components/exit/ExitView.tsx:10`（「不依賴 Gateway」）；`frontend/index_html/docs/audit/page.tsx:46` | 不經 Gateway 的 Exit 退路 | 合約位址全部來自 `/meta`（`ExitView.tsx:95-97`），環境不是 ready 時 `execute()` 直接拋錯（`:156`）；沒有可釘選的合約位址環境變數（`frontend/libs/config.ts:145-147`） | **高**：Gateway 停機後重新整理頁面，網站上就無法發起或領取 Exit |
| FP-3 | b | `frontend/docs/CHANGELOG.md:212`；`frontend/docs/STRUCTURE.md:106` | 跨鏈入金可在 Gateway 停機時自行入帳 | `runSelfSettle` 需要 Gateway 的 `/crosschain/config`，加上 Gateway 的入金紀錄或記憶體中的 txHash（`CrossChainDeposit.tsx:235-236`、`:466-469`）；不能手動輸入來源鏈 txHash | 中：Gateway 失聯後重新開啟頁面，就無法接續在途的入金 |
| FP-4 | a | `frontend/lang/home.ts:49`「內部審查發現的問題皆已修正」 | 審查發現全部修正 | 網站自己的審查頁寫「已處理或列為限制」（`docs/audit/page.tsx:197`）；`IMPLEMENTATION_PROGRESS.md:284` 有 L5 未修 | 首頁宣稱過度，且與審查頁矛盾 |
| FP-5 | b | `frontend/lang/home.ts:49`、`:54-55`（「已在測試網驗證」「試一次完整流程」） | 在網站上能走完完整流程 | 那些驗證是用腳本／SDK 做的；前端的簽名流程全部還沒實測（BACKLOG FE-ACC-02）；前端也沒有簽發憑證（prepare／issue）的流程（`TODO.md:603`） | 文案容易讓人以為前端流程已驗證 |
| FP-6 | a | `frontend/docs/REDESIGN_2026-10.md` §3.1；`INTEGRATION_STATUS.md` §9.1 | 首頁有從 `/meta` 讀取的「即時部署資訊」 | 首頁已沒有任何 `/meta` 讀取（CHANGELOG 記錄已移除）；網路名稱寫死；`meta.timelock` 有解析但沒有顯示 | 文件過時；治理揭露沒有和實際部署綁在一起 |
| FP-7 | b | `REDESIGN_2026-10.md` §3.3（`?p=` 可分享、可搜尋） | 分享連結開到指定的供應商 | 清單只抓第一頁 24 筆（`useGatewayQueries.ts:101`）；`?p=` 不在其中時**默默改顯示第一筆**（`ProvidersView.tsx:168-170`）；搜尋只過濾已載入的 24 筆 | 分享連結可能顯示**另一個**供應商 |
| FP-8 | a | `TODO.md:475`（已勾「tags 有值才顯示」） | 顯示 Provider 標籤 | `tags` 有解析（`validate.ts:326`），但沒有任何元件顯示 | 已勾選的項目在改版時被靜默拿掉 |
| FP-9 | b | `TODO.md:485`「累計收益並標示含待上鏈」；`INTEGRATION_STATUS.md` | A4／A6 的標籤與提示 | 只寫「累計收益」（`ProviderDashboardView.tsx:186`），沒標示含待上鏈；`lang/app.ts` 中 `userDashboardText` 等文案都沒被引用，裡面還有過時的「本階段前端不提供註冊操作」 | 收益語意不清楚 |
| FP-10 | b | `REDESIGN_2026-10.md` §7.4；`STRUCTURE.md:96`（D12 只允許 EOA） | 合約錢包不能進行任何簽名操作 | `accountKind` 只在錢包已在正確的鏈上時才查 `eth_getCode`（`useActiveWallet.ts:338`）；結果是 `unknown` 時照樣放行（`ActionGate.tsx:86-97`）；跨鏈 `runSelfSettle` 完全沒有經過這個檢查 | 合約錢包可能送出注定失敗的交易 |
| FP-11 | c | BACKLOG FE-REQ-01 | 用證據檔自行送鏈結算 | 前端沒有 `postSettlement` | 已知待辦 |
| FP-12 | c | FE-REQ-02／03 | Exit 挑戰、雙簽罰沒 | 沒有 `challenge`、`slashEquivocation` | 已知待辦 |
| FP-13 | c | FE-REQ-04 | 跨鏈 Gasless 燒毀、來源鏈 Zap | 只有 `/gasless/deposit` 與目標鏈 Zap | 已知待辦 |
| FP-14 | c | FE-REQ-05、FIX-05 | 前端釘選 Vault 位址 | 沒有這個設定（與 FP-2、F-2 相關） | 已知待辦 |
| FP-15 | c | FE-REQ-06、FIX-10 | 代送請求的歷史清單 | 沒有呼叫 `/user/{addr}/gasless/requests` | 已知待辦 |
| FP-16 | c | FE-REQ-10、D18 | 隱私說明頁 | 沒有這個頁面 | 已知待辦 |
| FP-17 | c | FE-ACC-01～05；`TODO.md:568` | 用真實 Gateway 與錢包驗收 | A1～A7 的驗收項目都未勾 | 已知待辦 |
| FP-18 | c | FE-FIX-03／04／06 | 收到的憑證不能篩選；爭議結案依鏡像資料判斷；出金沒有預先檢查 | 與 BACKLOG 的描述一致 | 已知待辦 |

方向相反的文件過時（程式比文件新）：`frontend/index_html/docs/whitepaper/page.tsx:123` 仍寫 Gasless 與 Zap「本網站尚未提供操作頁面」；`TODO.md:601-604`（§11）仍寫同鏈入金、出金、註冊、爭議、Exit 頁「仍未做」。

---

## 5. 建議的處理順序

1. **資金退路**：C-1、C-2（合約與規格 §3 的領取公式）→ B-1（自行結算分批）→ FP-1（匯出格式對齊 `provider-settle.js`）→ F-7（備份含 SENDING）→ FP-2（Exit 不依賴 `/meta`，例如釘選位址）。
2. **使用者資金保護**：F-1（Zap 本地核對報價）、C-3、C-4（雙簽補償）、B-6（store 鎖的原子性，避免意外雙簽）。
3. **風控與同步**：BP-1（對帳差異接到 guards）、B-2（曝險檢查鎖供應商）、B-3（null 區塊視為未知）、B-5（到期掃描飢餓）、BP-7（停滯門檻一致）。
4. **文件與宣稱**：CP-1、CP-2、CP-6、FP-4、FP-5、FP-6 等，讓規格、註解與首頁文案回到實際保證。
5. **建置**：C-12（把 OpenZeppelin 釘成 submodule 或寫進安裝步驟），否則 CI 與全新 clone 都無法編譯。

合約修正（C-1～C-4）依 D21 要在測試網重新部署，並沿用既有的 storage layout 檢查與遷移紀錄；每項修正都應補上「修正前失敗、修正後通過」的回歸測試。
