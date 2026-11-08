# 專案理解筆記與待確認發現（2026-10-27）

> **這是 2026-10-27 的快照，之後沒有更新。** 目前的架構與組成見 [介面設計總覽 §0](Backend/docs/X402_Interface_Design.md#0-目前架構v32026-11-08)。
> 之後的主要變更：FIX_PLAN 的修正（PR #22，2026-11-02）、跨鏈的免 gas 與 Zap 介面（PR #26）、代理錢包的 MCP server 與主控台頁（2026-11-08，在 `FP`）。
> 下面第 5 節的發現，處理結果見 FIX_PLAN 與 TODO。

> 唯讀盤點的紀錄：閱讀文件與程式，**未修改產品程式、未執行 build／測試、未部署或送交易**。基準 commit `aeaf7e9`。
> 程式審查結果見 [CODE_REVIEW_2026-10-27.md](CODE_REVIEW_2026-10-27.md)。修正規劃與核對結果見 [FIX_PLAN_2026-10-27.md](FIX_PLAN_2026-10-27.md)。
> 規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準；實作狀態與測試證據以 [IMPLEMENTATION_PROGRESS.md](IMPLEMENTATION_PROGRESS.md)、[TODO.md](TODO.md) 為準。
> 本檔的測試數字轉述自上述文件，本次沒有重跑。

## 1. 一句話

給 AI Agent 與 API 的 USDC 微支付協議（前端品牌 Settle402）：使用者入金到鏈上 Vault → 簽圈存授權、Gateway 附署成為支付憑證 →
供應商離線驗證並提供服務 → 供應商簽用量回報 → Gateway 每小時批次上鏈（以 `macaroonId` 逐筆去重）→ 出金；
Gateway 不配合時，供應商可在寬限期後自行送鏈結算，使用者可走 Exit 取回。

## 2. 組成

| 目錄 | 技術 | 內容 |
|---|---|---|
| `foundry/` | Solidity 0.8.30、OZ Upgradeable（UUPS、Ownable） | Vault、Registry、Dispute、ExitManager、Solver（CCTP V2）；DepositRouter／SourceRouter（不可升級、無 owner）；PaymentGateway 停用 |
| `Backend/` | Node、Express 5、ethers 6、Prisma 7（PostgreSQL）、ioredis | Gateway API（`/v1`）、Indexer、workers（outbox、settlement、expiry、reclaim、reconciliation、exitChallenger、cctpWatcher、solverBot、cctpRelayer、gaslessRelayer）、`sdk/`（供應商 middleware、無頭代理、會話協議、E2EE）、`experiments/` |
| `frontend/` | Next.js 14、Privy、React Query、viem | `(site)`：首頁、供應商、文件、登入；`(console)`：總覽、憑證、活動、入金（錢包／Gasless／跨鏈／Zap）、出金、Exit、爭議、供應商後台／設定／證據匯出 |

## 3. 核心規則速查

- **簽名**：domain A `{name:"X402", version:"1", chainId, verifyingContract: Vault}` 用於 `LockAuthorization`、`UsageReport`、`SettlementAttestation`、`WithdrawRequest`、`AuthQuery`（僅鏈下）；domain B `X402Vault` 只用於 `WithdrawProof`。後端 `core/eip712.js` 與 `lib/X402Types.sol` 一致，有共用向量測試。
- **憑證**：名稱沿用 macaroon，實際是 x402 v2 PaymentPayload（ECDSA 使用者簽名＋Gateway 對同一 digest 的附署），沒有 HMAC／caveat。
- **時間線（E = expiresAt）**：E+15m 回報期限；E+2h 前結算需 Gateway 結算附署（階段一）；E+2h～E+4h 供應商可自行送鏈（階段二）；E+4h 後不可再結算。
- **爭議**：結算上鏈後 72h 內；保證金 `max(0.1 USDC, 10%)` 由錢包支付；證據期 1～7 天；仲裁逾時 7 天不退款、退保證金；退款順序為供應商 Vault 餘額 → 質押 → `unpaid`；雙簽罰沒質押的 10%。
- **Exit**：`claimableAt = requestedAt + 1h + challengePeriod`（> 4h）；領取 `min(申報額, 可用餘額 − 仍有效的挑戰)`（飽和減法）；被挑戰的圈存結算或過了結算期限後可以 `releaseChallenges` 釋放（2026-10-27 依 FIX_PLAN C-1、C-2 修正，待測試網重新部署）；結算與 Exit 不受 pause。
- **帳本**：PG 權威，六個分桶，唯一 `opKey` 冪等，鏈上事件鍵含 blockHash，重組以反向分錄撤銷；Redis 只是可重建投影與限流。
- **Indexer**：只用 `safe`，不降級為 `latest`；`scannedBlock` 與 `appliedBlock` 分開；死信／停滯／赤字時停止簽發與出金。

## 4. 進度（依既有紀錄）

| 項目 | 紀錄中的狀態 |
|---|---|
| 合約 | `forge test` 295 通過、4 項 fork 測試在未設 RPC 時略過 |
| 後端 | 單元 48、整合 119（真實 anvil＋PG＋Redis）通過；`npm test` 不含整合測試 |
| 測試網 | Base Sepolia（84532）重新部署，Vault `0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5`；t01～t06 與約 14 小時長時間運轉通過，三方對帳無差異 |
| 評估 | 驗證延遲 < 1 秒達成；跨鏈 10 秒內**未達成**（22～33 秒）；gas 省 90% 需一張憑證涵蓋約 14～22 次以上呼叫 |
| 前端 | 頁面接真實 API／鏈上資料、無 mock；**錢包簽名與交易流程尚未用真實錢包驗收**（`frontend/docs/BACKLOG.md` FE-ACC-01～06）；缺供應商自行結算、Exit 挑戰、雙簽罰沒介面 |
| TODO | 150 項已勾、82 項未勾，多為主網門檻、金鑰輪替演練、前端錢包驗收、歷史資料盤點 |

## 5. 本次盤點的發現（待決定是否處理）

「已核對」表示本次直接讀程式確認；其餘為讀程式所得、尚未寫測試重現。

| # | 發現 | 位置 | 核對 | 影響 |
|---|---|---|---|---|
| F1 | OpenZeppelin upgradeable 不在 repo：被 `.gitignore` 排除、不是 submodule、`foundry.lock` 也沒有；CI 沒有安裝步驟 | `foundry/.gitignore`、`foundry/.gitmodules`、`foundry/.github/workflows/test.yml` | 已核對 | 全新 checkout 與 CI 的 `forge build` 會失敗；也無法從 repo 重現所用的 OZ 版本 |
| F2 | `REFUND_AND_SLASH` 先以質押補足退款、再罰沒；罰沒上限以已扣減的質押計算，罰沒額大時整筆裁決 revert | `foundry/src/Dispute.sol` `_close`、`Registry.sol` `slash` | 已核對 | 仲裁者可改用較小罰沒額重送，不造成資金損失；但與裁決參數的直覺不符 |
| F3 | Vault 標頭註解宣稱沒有角色能不經使用者簽名移動其餘額，但 `ROLE_DISPUTE` 會移動供應商餘額；停用中的 `ROLE_CROSS_CHAIN` 可無擔保入帳 | `foundry/src/Vault.sol` | 未逐行核對 | 文件／註解精確度；兩個停用角色目前未授予 |
| F4 | `Deploy.s.sol` 預設 `MIN_STAKE` 100 USDC、`EVIDENCE_PERIOD` 2 天，實際測試網部署為 10 USDC、1 天 | `foundry/script/Deploy.s.sol:86-88`、`foundry/deployments/84532.json` | 已核對 | 依預設值重新部署會得到不同參數 |
| F5 | `prisma/schema.prisma` 檔頭仍寫 v2，v2 舊表仍在 schema | `Backend/prisma/schema.prisma` | 未逐行核對 | 維護時易誤讀 |
| F6 | `Backend/package.json` 的 `main` 指向不存在的 `index.js`；未固定 Node 版本；`pino`、`ws` 未被引用 | `Backend/package.json` | 已核對 | 整理項 |
| F7 | 根目錄 `README` 是空檔 | `README` | 已核對 | 對外說明缺失 |

設計如此、非缺陷（記錄以免重複追查）：

- `Vault.depositFor`／`depositToTreasury` 不受 pause：註解說明爭議結案（含質押補償）不應被暫停阻擋。副作用是 pause 期間 Router 與 Solver 的入金仍可進行。
- Solver 本身不檢查 `destinationCaller`：前端與 SourceRouter 固定設為 Solver；未設定者需 owner `sweepUnaccounted`，已列於規格 §12.8。
- 單一 EOA owner、無 timelock；KMS／HSM 未實作：已揭露的測試網信任假設（D17），主網門檻見 TODO TASK-SC-08、TASK-BE-13。
- `/x402/external-pay` 一律回傳停用；`/providers/:a` 的 `openapiSpec` 為 null（B6 留待後續）。
