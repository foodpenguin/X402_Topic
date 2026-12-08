# Settle402 合約（foundry/）

本目錄是 Settle402 的 Solidity 合約與 Foundry 專案：USDC 託管（Vault）、供應商質押（Registry）、支付爭議（Dispute）、鏈上退出（ExitManager）、跨鏈入金（Solver）與入金周邊合約（DepositRouter、SourceRouter）。本文件以 `src/`、`script/`、`deployments/` 與設定檔的內容為準；規則語意（時間窗、簽名、狀態轉移）不在這裡重寫，一律見 [協議規格 v3](../Backend/docs/Protocol_Spec_v3.md)。專案總覽見 [根目錄 README](../README.md)，後端見 [Backend/README.md](../Backend/README.md)。

## 1. 合約清單

| 合約 | 檔案 | 職責 | 可升級 | owner |
|---|---|---|---|---|
| Vault | `src/Vault.sol` | 唯一持有使用者、供應商、國庫 USDC 的合約：入金、簽名出金、逐筆授權結算、爭議保留與保證金、支出委託、Exit 放款 | UUPS | 有 |
| Registry | `src/Registry.sol` | 供應商以 USDC 質押註冊（無審核）、解質押、罰沒與補償 | UUPS | 有 |
| Dispute | `src/Dispute.sol` | 綁定 Vault 逐筆結算紀錄的支付爭議；供應商雙簽舉證與罰沒 | UUPS | 有（同時是仲裁者） |
| ExitManager | `src/ExitManager.sol` | Gateway 不配合時的鏈上退出：申報、挑戰期、挑戰、領取 | UUPS | 有 |
| Solver | `src/Solver.sol` | Circle CCTP V2 跨鏈入金：白名單 Solver 墊付、以 CCTP 訊息報銷 | UUPS | 有 |
| DepositRouter | `src/DepositRouter.sol` | 同鏈 Gasless 入金（EIP-3009）與 Zap 入金（Uniswap v3 換 USDC） | 否 | 無 |
| SourceRouter | `src/SourceRouter.sol` | 來源鏈的 Gasless 跨鏈燒毀與原子化 Zap 燒毀（CCTP V2） | 否 | 無 |
| RouterBase | `src/RouterBase.sol` | 兩個周邊合約的共用邏輯（EIP-3009 收款、Uniswap 換幣、路徑檢查），抽象合約 | 否 | 無 |

介面在 `src/interface/`：`IVault`、`IRegistry`、`IDispute`、`IExitManager`、`ISolver`，以及外部協議的最小介面 `ICctpV2`（MessageTransmitterV2、TokenMessengerV2）與 `IRouterDeps`（EIP-3009、Uniswap SwapRouter02、WETH9）。

函式庫在 `src/lib/`：

- `X402Types.sol`：EIP-712 結構與 digest（`LockAuthorization`、`UsageReport`、`SettlementAttestation`、`WithdrawRequest`、`SpendingMandate`、`DelegateAcceptance`、`RevokeMandate`）。共用 domain 為 `{name: "X402", version: "1", chainId, verifyingContract: Vault}`；Vault 另以 OpenZeppelin `EIP712Upgradeable` 提供出金 `WithdrawProof` 用的 domain `{name: "X402Vault", version: "1", ...}`。型別表見規格 §4。
- `CctpMessageV2.sol`：解析 CCTP V2 訊息與燒毀訊息的欄位（只讀欄位，真偽由 Circle 的 MessageTransmitterV2 驗證）。

### 角色與權限（以合約與部署腳本為準）

Vault 的 `onlyRole` 以 `_authorizedContracts[role]` 單一地址判斷，由 owner 以 `setAuthorizedContract` 設定。

| 角色常數 | 部署後授予對象 | 可呼叫的函式 |
|---|---|---|
| `ROLE_DISPUTE` | Dispute 代理 | `executeDisputeRefund`、`reserveDisputeAmount`、`releaseDisputeAmount`、`reserveDisputeBond`、`releaseDisputeBond` |
| `ROLE_EXIT` | ExitManager 代理 | `executeExit`（繞過出金簽署者，不受 pause 影響） |
| `ROLE_CROSS_CHAIN` | 不授予 | `creditUser`、`creditTreasury`（凍結入口） |
| `ROLE_PAYMENT_GATEWAY` | 不授予 | `debitUserToTreasury`（凍結入口） |

`Deploy.s.sol` 在部署後讀回並 `require` 兩個停用角色為零地址；Solver、DepositRouter、SourceRouter 不持有任何 Vault 角色，只呼叫無須許可的 `Vault.depositFor`／`depositToTreasury`，或（SourceRouter）呼叫 Circle 的 TokenMessenger。

非角色的權限：

| 權限者 | 可做的事 |
|---|---|
| 任何人 | `Vault.postSettlement`（逐筆結算；每筆仍須使用者、Gateway 附署與供應商簽名）、`Vault.depositFor`、`*WithdrawFor`（須帳戶本人的 `WithdrawRequest` 簽名，每份同意只能用一次）、`registerMandate`（須擁有者簽委託與委派金鑰簽 `DelegateAcceptance`；沒有 msg.sender 限制）、`revokeMandateFor`、`Dispute.autoResolve`／`resolveByTimeout`／`slashEquivocation`／`claimEquivocationCompensation`、`ExitManager.challenge`／`releaseChallenges`、`Solver.settle` |
| 帳戶本人 | `deposit`、`providerWithdraw`／`userWithdraw`（須 Gateway 出金簽署者的 `WithdrawProof`）、`revokeMandate`、`Registry.registerProvider`／`updateProvider`／`initiateUnstake`／`completeUnstake`、`Dispute.openDispute`（結算的使用者）／`submitEvidence`（爭議雙方）、`ExitManager.requestExit`／`cancelExit`／`finalizeExit`／`finalizeExitWithRelease` |
| Vault owner | `pause`／`unpause`（只擋 `deposit`、出金與 `registerMandate`，不擋逐筆結算、`depositFor`、Exit、撤銷委託）、`setAuthorizedContract`、`setWithdrawSigner`、`setAttestationSigner`／`revokeAttestationSigner`、`setSettlementFeeBps`、`setDailyWithdrawLimit`、`withdrawTreasury`、UUPS 升級 |
| Registry owner | `setMaxSlashPercentage`、`setMinStake`、`setDisputeContract`、`setVault`、UUPS 升級 |
| Dispute owner | `resolveDispute`（仲裁）、`setEvidencePeriod`、UUPS 升級 |
| ExitManager owner | `setChallengePeriod`、UUPS 升級 |
| Solver owner | `addSolver`／`removeSolver`、`setSourceDomain`、`setFees`、`sweepUnaccounted`（只取走帳外餘額）、UUPS 升級 |
| 白名單 Solver | `depositLiquidity`、`fulfillIntent`（墊付）；`withdrawLiquidity` 只看自己的流動性餘額，移出白名單後仍可提領 |
| Dispute 合約（Registry 視角） | `Registry.slash`、`Registry.compensate`（`onlyDispute`） |

## 2. 關鍵常數與參數

數值取自合約常數與初始化參數；語意見規格 §2、§3、§5、§6、§12。

### 常數

| 常數 | 值 | 位置 |
|---|---|---|
| `MAX_MACAROON_TTL` | 3600 秒 | Vault |
| `SETTLEMENT_GRACE` | 2 小時（階段一，須 Gateway 結算附署） | Vault |
| `SELF_SETTLE_WINDOW` | 2 小時（階段二，供應商可自行送出） | Vault |
| `RELAY_CONSENT_WINDOW` | 2 小時 | Vault |
| `RELAY_CONSENT_MAX_SKEW` | 300 秒 | Vault |
| `MAX_SETTLEMENT_FEE_BPS` | 1000 | Vault |
| `REVOKE_GRACE` | 10 分鐘 | Vault |
| `MAX_MANDATE_DURATION` | 30 天 | Vault |
| `DISPUTE_WINDOW` | 72 小時，自結算 `postedAt` 起算 | Dispute |
| `ARBITRATION_PERIOD` | 7 天，自證據期結束起算 | Dispute |
| `MIN_BOND`／`BOND_DIVISOR` | 100000（0.1 USDC）／10；保證金 `max(MIN_BOND, 爭議金額 / 10)` | Dispute |
| `EQUIVOCATION_SLASH_BPS` | 1000（另受 Registry `maxSlashBps` 限制） | Dispute |
| 證據期範圍 | 1 天～7 天（私有常數 `MIN_EVIDENCE_PERIOD`／`MAX_EVIDENCE_PERIOD`） | Dispute |
| `COOLDOWN_PERIOD` | 7 天 | Registry |
| `MIN_CHALLENGE_PERIOD`／`MAX_CHALLENGE_PERIOD` | 12 小時／7 天；且須大於 `SETTLEMENT_GRACE + SELF_SETTLE_WINDOW` | ExitManager |
| `MAX_RELEASE_ITEMS` | 500 | ExitManager |
| `MAX_PLATFORM_FEE_BPS`／`MAX_SOLVER_SPREAD_BPS` | 各 300 | Solver |

Exit 窗口為 `MAX_MACAROON_TTL + challengePeriod`（`ExitManager._exitWindow`）。Vault 每日出金限額為固定 24 小時窗口，`0` 代表無限制。

### 初始化與可調參數

| 合約 | `initialize` 參數 | 可由 owner 調整 |
|---|---|---|
| Vault | `usdc`、`withdrawSigner`、`attestationSigner`、`owner`（皆不得為零地址） | 見上表 |
| Registry | `stakeToken`、`minStake`、`maxSlashBps`（至多 10000）、`owner` | `minStake`、`maxSlashBps`、Dispute 與 Vault 位址 |
| Dispute | `vault`、`registry`、`evidencePeriod`、`owner` | `evidencePeriod` |
| ExitManager | `vault`、`challengePeriod`、`owner` | `challengePeriod`（只影響之後發起的 Exit） |
| Solver | `usdc`、`vault`、`messageTransmitter`、`tokenMessenger`、`platformFeeBps`、`solverSpreadBps`、`owner`（本地 CCTP domain 由 MessageTransmitter 讀出） | 費率、白名單、來源 domain |
| DepositRouter | constructor：`usdc`、`vault`、`swapRouter`、`weth` | 無（immutable） |
| SourceRouter | constructor：`usdc`、`tokenMessenger`、`destinationDomain`、`destinationSolver`、`swapRouter`、`weth` | 無（immutable） |

`swapRouter` 與 `weth` 可同為零地址：該部署只提供 Gasless，不提供 Zap。

## 3. 合約之間的呼叫關係

| 呼叫者 | 被呼叫者 | 用途 |
|---|---|---|
| Registry | Vault | `depositFor`（質押補償給使用者）、`depositToTreasury`（罰沒款）、`getLastSettledAt` |
| Registry | Dispute | `completeUnstake` 檢查進行中爭議與延後的雙簽補償、`getDisputeWindow` |
| Dispute | Vault | `getSettlement`、`getReservedAmount`、`getUserBalance`、`getLastSettledAt`、`reserveDisputeBond`／`releaseDisputeBond`、`reserveDisputeAmount`／`releaseDisputeAmount`、`executeDisputeRefund` |
| Dispute | Registry | `slash`、`compensate`、`getProvider`、`isRegistered`、`getMaxSlashPercentage` |
| ExitManager | Vault | `getAvailableBalance`、`executeExit`、`isSettled`、`isValidAttestationSigner`、`delegatedChallengeView`、`mandateReleasable`、讀取時間窗常數 |
| Solver | Vault | `depositFor`、`depositToTreasury` |
| Solver | Circle MessageTransmitterV2 | `receiveMessage`（`settle` 同一筆交易內驗證證明並鑄幣） |
| DepositRouter | USDC、Uniswap SwapRouter02、Vault | `receiveWithAuthorization`、`exactInput`、`depositFor` |
| SourceRouter | USDC、Uniswap SwapRouter02、Circle TokenMessengerV2 | `receiveWithAuthorization`、`exactInput`、`depositForBurnWithHook`（目標鏈的 Solver 作為 mintRecipient 與 destinationCaller） |

Vault 不主動呼叫其他協議合約，只與 USDC 互動。Registry 的質押同樣是 USDC，與 Vault 餘額分開記帳。

## 4. 部署

### 腳本

| 腳本 | 合約 | 用途 |
|---|---|---|
| `script/Deploy.s.sol` | `Deploy` | 部署 Registry、Vault、Dispute、ExitManager（各為實作加 `ERC1967Proxy`），佈線並授予 `ROLE_DISPUTE`／`ROLE_EXIT`，必要時移轉 owner，讀回驗證後寫出 manifest |
| `script/DeploySolver.s.sol` | `DeploySolver` | 對既有 Vault 部署 Solver 代理、登記來源 domain 與白名單 Solver；不授予任何 Vault 角色 |
| `script/DeploySolver.s.sol` | `DeployMockCctpSource` | 僅供本機整合測試：在來源鏈 anvil 部署 MockUSDC 與模擬 CCTP；拒絕在 chainId 1、8453 執行 |
| `script/DeployRouters.s.sol` | `DeployDepositRouter` | 目標鏈部署 DepositRouter（USDC 位址自 Vault 讀出） |
| `script/DeployRouters.s.sol` | `DeploySourceRouter` | 來源鏈部署 SourceRouter |

三支腳本在本機鏈都 import `test/` 下的 Mock 合約（MockUSDC、模擬 CCTP、MockSwap）以部署測試替身；公開鏈不使用。

### 參數來源

腳本以環境變數取得參數，不讀 `.env` 以外的設定檔。主要變數：

| 腳本 | 必填 | 選填 |
|---|---|---|
| Deploy | `WITHDRAW_SIGNER`、`ATTESTATION_SIGNER`（兩者必須不同）；非本機鏈另需 `USDC_ADDRESS` | `OWNER`（預設部署者）、`MIN_STAKE`（預設 100 USDC）、`MAX_SLASH_BPS`（5000）、`EVIDENCE_PERIOD`（2 天）、`CHALLENGE_PERIOD`（12 小時）、`SETTLEMENT_FEE_BPS`（0）、`ABI_VERSION`（寫入 manifest） |
| DeploySolver | `VAULT`、`SOURCE_DOMAIN`、`REMOTE_TOKEN_MESSENGER`；非本機鏈另需 `MESSAGE_TRANSMITTER`、`TOKEN_MESSENGER` | `PLATFORM_FEE_BPS`（10）、`SOLVER_SPREAD_BPS`（20）、`SOLVERS`（逗號分隔）、`OWNER`；本機模擬另需 `CCTP_ATTESTER`、可選 `LOCAL_DOMAIN`（6） |
| DeployDepositRouter | `VAULT` | `SWAP_ROUTER`、`WETH`（須同時設或同時省略）、`QUOTER` |
| DeploySourceRouter | `USDC`、`TOKEN_MESSENGER`、`DESTINATION_DOMAIN`、`DESTINATION_SOLVER` | `SWAP_ROUTER`、`WETH`、`QUOTER` |

`Deploy` 的預設值只在 chainId 31337、84532、11155111 使用；其他 chainId（例如主網）的 `OWNER` 與每個參數都必須明確設定，否則部署失敗。`USDC_ADDRESS` 省略時只允許在 31337 部署 MockUSDC，且 USDC 必須為 6 位小數。公開測試網的實際參數（預設 `minStake` 10 USDC、`evidencePeriod` 1 天、`challengePeriod` 12 小時、`settlementFeeBps` 0，Solver 費率 10／20 bps）由後端腳本 `Backend/scripts/testnet/deploy.js`、`deploy-solver.js`、`deploy-routers.js` 決定並呼叫 forge（會送出鏈上交易，這些腳本內的鏈與金鑰處理見後端文件）；不要直接對公開鏈手動廣播，後端腳本會在廣播後以收據校正 `deployBlock` 並處理失敗殘留的 manifest（見 `DeployRouters.s.sol` 檔頭說明）。

### manifest 格式

腳本把部署結果寫入 `deployments/`，`foundry.toml` 的 `fs_permissions` 只開放此目錄的讀寫。後端與前端從這些檔案取得位址與參數。

| 檔案 | 產生者 | 內容 |
|---|---|---|
| `<chainId>.json` | Deploy | `protocolVersion`、`chainId`、`deployBlock`、`deployer`、`usdcDecimals`、`abiVersion`；`contracts`（各代理與 `*Implementation` 位址、`usdc`）；`params`（`minStake`、`maxSlashBps`、`evidencePeriod`、`challengePeriod`、`settlementFeeBps` 與各時間常數）；`roles`（`owner`、兩個簽署者、四個角色的目前持有者） |
| `<chainId>.crosschain.json` | DeploySolver | `contracts`（`solver`、`solverImplementation`、`vault`、`usdc`、`messageTransmitter`、`tokenMessenger`）、`source`（domain 與來源 TokenMessenger）、`params`（費率與上限）、`localDomain`、`mockCctp`、`solvers`、`owner`、`deployBlock` |
| `<chainId>.deposit-router.json` | DeployDepositRouter | `chainId`、`depositRouter`、`vault`、`usdc`、`swapRouter`、`weth`、`quoter`、`testToken`、`mockDex`、`deployBlock` |
| `<chainId>.source-router.json` | DeploySourceRouter | `chainId`、`sourceRouter`、`tokenMessenger`、`destinationDomain`、`destinationSolver`、`usdc`、DEX 欄位、`deployBlock` |
| `<chainId>.cctp-source.json` | DeployMockCctpSource | 本機測試用的模擬 CCTP 來源鏈 |
| `archive/` | 後端部署腳本 | 重新部署前搬入的舊 manifest（檔名帶部署區塊） |

manifest 的參數與角色寫入的是腳本讀回的鏈上值，不是輸入值。31337、31338、31339 的 manifest 為本機測試產物，已列入 `.gitignore`。`84532.crosschain.json` 另有 `sources[]`（多條來源鏈的 `chainId`、`domain`、`tokenMessenger`），這個欄位不是 `DeploySolver.s.sol` 寫出的，而是 `Backend/scripts/testnet/deploy-solver.js` 登記額外來源鏈時補上。公開測試網的兩種 router manifest 另有 `deployTxHash`，同樣由後端部署腳本在確認收據後補上，連同改寫的 `deployBlock`。`broadcast/` 保存各次 `forge script` 的廣播紀錄（本機鏈與 dry-run 除外）。

### 目前測試網（Base Sepolia，chainId 84532）

位址與區塊以 `deployments/84532*.json` 為準，下表僅為快照；重新部署後以 manifest 為準。前幾次部署的 manifest 在 `deployments/archive/`。

| 項目 | 值 |
|---|---|
| 核心部署區塊 | 66977712 |
| Vault（代理） | `0xfdb03B9c5daCd88d07954d33e210043C35072111` |
| Registry／Dispute／ExitManager（代理） | `0x9F20ad9DbD16198Ec33C75565Bf0781c2481C40a`／`0x9B33696BC936D0412b62811e40BA0Db65F388F2d`／`0xffcCE0FAc39D82a33aF73651df0Dff44F692Fd3B` |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| CCTP TokenMessengerV2／MessageTransmitterV2 | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA`／`0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` |
| Solver（代理），部署區塊 | `0xdEaDC4898F9385dEeD43A25bbE3A7C3Aa305D957`，66977879 |
| DepositRouter，部署區塊／Uniswap v3 QuoterV2 | `0x641b4eC386BBc4592aDA22dCE6ec88c5389A5c4E`，66978130／`0xC5290058841028F1614F3A6F0F5816cAd0df5E27` |
| SourceRouter（Ethereum Sepolia 11155111，區塊 12264270） | `0xF6f32cB633016C903B9F480BdF369cB2ad944A42` |
| SourceRouter（Arbitrum Sepolia 421614，區塊 334747775） | `0x4CEAeF2e338aD28472C20688e669197FAe4c7286` |
| 部署參數 | `minStake` 10 USDC、`evidencePeriod` 1 天、`challengePeriod` 12 小時、`maxSlashBps` 5000、`settlementFeeBps` 0；Solver 費率 10／20 bps |
| Vault 角色（manifest 的 `roles`） | `ROLE_DISPUTE` 為 Dispute 代理、`ROLE_EXIT` 為 ExitManager 代理；`ROLE_CROSS_CHAIN`、`ROLE_PAYMENT_GATEWAY` 為零地址 |
| owner | 部署者 `0x111cF245355BDe9633C530f701B6B64D71a22BCA`（核心合約與 Solver 相同）；Gateway 的出金簽署者與附署者是另外兩個地址（見 `84532.json` 的 `roles`） |

### 治理信任假設

以腳本與合約實際行為為準：

- 五個可升級合約（Vault、Registry、Dispute、ExitManager、Solver）的 owner 在 84532 都是同一個 EOA（即部署者；`Deploy` 在 `OWNER` 未設定時不移轉）。沒有 timelock、多簽或升級延遲。
- owner 可：升級任一合約改寫規則、用 `setAuthorizedContract` 把 Vault 的角色指派給任意地址、更換或撤銷 Gateway 附署者與出金簽署者、`withdrawTreasury` 取走國庫、用 `Registry.setVault`／`setDisputeContract` 改變質押與罰沒的去向。`pause()` 不阻擋逐筆結算與 Exit，但不代表 owner 無法影響這兩條路徑。
- 爭議仲裁者就是 Dispute 的 owner（`resolveDispute` 為 `onlyOwner`）；仲裁逾時、供應商未回應等路徑由任何人觸發，不依賴 owner。
- Gateway 的兩把金鑰（出金簽署者與附署者）是鏈上的信任錨：附署者可對圈存與結算金額附署，出金簽署者可簽 `WithdrawProof`；每筆結算仍需使用者與供應商簽名，代送出金仍需帳戶本人簽名。
- 周邊合約（DepositRouter、SourceRouter）不可升級、沒有 owner；位址設錯無法修正，只能重新部署，所以腳本在部署前檢查目標位址有程式碼。
- Solver 的 owner 可停用來源 domain（在途訊息的 `settle` 會 revert 直到重新啟用），也可調整之後才執行的費率。細節與殘餘風險見規格 §12.8。

## 5. 開發與測試

### 依賴

| 依賴 | 版本（`foundry.lock`） | 引入方式 |
|---|---|---|
| Solidity | `0.8.30`（`foundry.toml` 的 `solc_version`，優化器 200 runs） | Foundry 自動下載 |
| forge-std | v1.16.1 | 直接提交在 `lib/forge-std/`（不是 submodule） |
| OpenZeppelin Contracts Upgradeable | v5.6.1 | git submodule：`lib/openzeppelin-contracts-upgradeable`（宣告於根目錄 `.gitmodules`） |
| OpenZeppelin Contracts | 隨上者 | 上者的巢狀 submodule：`lib/openzeppelin-contracts-upgradeable/lib/openzeppelin-contracts` |

`remappings` 寫在 `foundry.toml`（沒有 `remappings.txt`）：`@openzeppelin/contracts/` 指向上述巢狀的 `openzeppelin-contracts/contracts/`，`@openzeppelin/contracts-upgradeable/` 指向 `openzeppelin-contracts-upgradeable/contracts/`。因為 OpenZeppelin 是巢狀 submodule，clone 時須遞迴：

```shell
git clone --recurse-submodules <repo>
# 已 clone 的話
git submodule update --init --recursive
```

CI 使用 Foundry v1.7.1（`.github/workflows/ci.yml`）。`foundry.toml` 的 `extra_output = ["storageLayout"]` 供 layout 檢查使用。

### 建置與測試

在 `foundry/` 執行：

```shell
forge build
forge test
forge test --match-path "test/Vault.t.sol"     # 單一檔案
forge test --match-contract SettlementTest -vvv # 單一合約並顯示 trace
```

測試依主題分檔：

| 位置 | 內容 |
|---|---|
| `test/Vault.t.sol`、`Settlement.t.sol`、`Mandate.t.sol` | Vault 入出金、逐筆結算、支出委託 |
| `test/Dispute.t.sol`、`ExitManager.t.sol`、`Registry.t.sol` | 爭議、Exit、質押 |
| `test/Solver*.t.sol`、`CctpMessageV2.t.sol` | 跨鏈入金與 CCTP 訊息解析 |
| `test/DepositRouter.t.sol`、`SourceRouter.t.sol` | 周邊合約（使用模擬的 USDC、Uniswap、CCTP） |
| `test/X402TypesVector.t.sol` | EIP-712 digest 向量，與後端的實作交叉比對 |
| `test/*Invariant.t.sol` | Vault 償付、Solver 流動性、支出委託額度的 invariant 測試 |
| `test/audit/` | 先前發現的缺陷（爭議、支出委託、Vault 與 Solver）的回歸測試 |
| `test/GasBenchmark.t.sol` | 批次結算 gas 量測，輸出供 `Backend/experiments/exp3-gas.js` 解析；不是功能測試 |
| `test/helpers/`、`test/mocks/` | 共用 fixture、MockUSDC（含 EIP-3009）、模擬 Uniswap 與 CCTP |

Fork 測試在 `test/fork/RoutersFork.t.sol`，驗證周邊合約的介面假設在真實測試網合約上成立。只有設定下列環境變數才會執行，未設定時整組以 `vm.skip` 略過（`forge test` 顯示 skipped，不算失敗）：

| 環境變數 | 用途 |
|---|---|
| `FORK_ETHEREUM_SEPOLIA_RPC` | 來源鏈（SourceRouter） |
| `FORK_BASE_SEPOLIA_RPC` | 目標鏈（DepositRouter） |

fork 測試只讀鏈上狀態並在本機模擬，不會送出交易。執行與一般測試相同：`forge test --match-path "test/fork/*"`。

### Storage layout 檢查

五個 UUPS 合約（Vault、Registry、Dispute、ExitManager、Solver）的 storage layout 快照存在 `storage-layout/<合約>.json`。`scripts/check-storage-layout.js` 以 `forge inspect` 比對目前 layout 與快照：既有變數的 slot、offset、型別不得改變，不得刪除，只允許在最後附加。

```shell
node scripts/check-storage-layout.js            # 檢查；不相容時 exit 1（CI 會執行）
node scripts/check-storage-layout.js --update   # 以目前 layout 覆寫快照
```

附加新變數後檢查會報「相容」並提示更新；`--update` 前須人工確認差異合理。此檢查是升級安全的必要條件，不是充分條件，仍需審查初始化與資料遷移。DepositRouter、SourceRouter 不可升級，不在檢查範圍。

### ABI 與後端同步

後端的 ABI 檔 `Backend/src/chain/abis.generated.json` 由編譯產物產生，涵蓋 Vault、Registry、Dispute、ExitManager、Solver、DepositRouter、SourceRouter。修改合約的函式、事件或錯誤後：

```shell
forge build                              # 在 foundry/
cd ../Backend && npm run abis:gen        # 重新產生
npm run abis:check                       # 只比對；CI 與 npm test 都會執行
```

ABI 檔的雜湊會寫入部署 manifest 的 `abiVersion`，Gateway 啟動時核對，避免後端與已部署合約的 ABI 不一致。修改簽名格式、事件或狀態機時，另須同步後端的 EIP-712 實作、前端簽署與 `test/X402TypesVector.t.sol` 的向量。

## 6. 目錄結構

```
foundry/
  src/                合約、interface/、lib/
  script/             部署腳本
  test/               測試；helpers/、mocks/、audit/（缺陷回歸）、fork/
  deployments/        部署 manifest；archive/ 為舊部署
  storage-layout/     UUPS 合約的 layout 快照
  scripts/            check-storage-layout.js
  broadcast/          forge script 廣播紀錄
  lib/                forge-std 與 OpenZeppelin
  foundry.toml、foundry.lock
```

Vault 的 `ROLE_PAYMENT_GATEWAY`、`ROLE_CROSS_CHAIN` 不授予；`Deploy.s.sol` 在部署後要求兩者為零地址。
