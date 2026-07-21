# X402 改版規劃 — 純支付介面 + 免審核 + 免信任

> **版本**: draft-1
> **日期**: 2026-07-16
> **性質**: 架構改版規劃文件（實作前規格）
> **前置閱讀**: [X402_Interface_Design.md](./X402_Interface_Design.md) 第 12 節

---

## 0. 目標定調

| 維度 | 現況 (v1.2) | 目標 |
|------|------------|------|
| 產品定位 | 支付 + 資料傳遞中介（E2EE、Direct Mode、Provider SDK middleware） | **純支付介面**：資料層完全出協議範圍，供應商自行決定傳輸方式 |
| 加入門檻 | 質押即可註冊（鏈上已免審核），API 層有 Admin 色彩 | **免審核**：任何人質押即上架、任何人入金即消費，無任何審批流程 |
| 信任模型 | 託管：單一 `_withdrawSigner` 決定所有出金 | **免信任出口**：熱路徑保持託管換 UX，但使用者/供應商隨時可經鏈上逃生通道拿回資金，不需 Gateway 配合 |

三個工作流：**W1 純支付介面（縮範圍）**、**W2 免審核（去許可）**、**W3 免信任出口（trust-minimized exit）**。

---

## 1. 原始碼盤點 — 影響規劃的關鍵發現

以下由逐行閱讀 `foundry/src/*.sol`、`Backend/src/redis/`、`schema.prisma`、`Gateway_interface.yaml` 得出。

### F1（阻斷級）Vault 缺少「使用者 → 供應商」的鏈上結算入帳路徑

`Vault.sol` 中 `_userBalances` 的增加路徑只有三條：`deposit()`（存款人自己）、`creditUser()`（限 ROLE_CROSS_CHAIN）、`executeDisputeRefund()`（限 ROLE_DISPUTE，退給使用者）。**沒有任何路徑把已結算的金額記到供應商名下**。但 `providerWithdraw()` / `batchProviderWithdraw()` 在驗簽後檢查 `_userBalances[provider] >= amount`（[Vault.sol:313](../../foundry/src/Vault.sol), [Vault.sol:344](../../foundry/src/Vault.sol)）——供應商鏈上餘額永遠是 0，**供應商出金必定 revert**。

同一枚硬幣的另一面：使用者鏈下消費後，鏈上 `_userBalances[user]` 仍是全額，帳實不符完全依賴 Gateway「只簽淨額」的自律。

→ 必須新增**結算入帳（Settlement Posting）**機制，這同時是 W3 exit 挑戰機制的地基（見 §4.2）。

### F2（阻斷級）Dispute 可被任意人虛構爭議掏空供應商

`Dispute.openDisputeWithDetails()` 是無存取控制的 external 函式，`provider` 與 `disputedAmount` 由呼叫者自由填寫，合約不驗證 macaroon 是否存在、金額是否真實（[Dispute.sol:84](../../foundry/src/Dispute.sol)）。攻擊路徑：

1. 攻擊者以虛構 macaroonId 開爭議，`disputedAmount` = 目標供應商的 Vault 全部餘額
2. 供應商若未在證據期內（最短 1 天）注意到鏈上事件並提交證據
3. 任何人呼叫 `autoResolve()` → `executeDisputeRefund()` 全額轉給攻擊者

v1.2 的實際防線是「爭議都經過 Gateway API 建立」——這是**用中心化許可掩蓋的合約漏洞**，在免審核架構下直接致命。→ 爭議開啟必須綁定可驗證的圈存承諾（見 §3.2）。

### F3（高）Registry 解質押可逃脫 Slash

`completeUnstake()` 不檢查進行中爭議（[Registry.sol:148](../../foundry/src/Registry.sol)）。冷卻期 7 天、證據期上限 7 天——供應商作惡後立即 `initiateUnstake()`，邊界競態下可在裁決前取回全部質押金。且 `completeUnstake()` 會 `delete _providers[msg.sender]`，之後 `slash()` 因 `NotRegistered` 而 revert。

### F4（中）UUPS 升級權 = 免信任的後門

六個合約全部是 UUPS + `onlyOwner` 升級。owner 可即時替換實作，任何鏈上逃生通道都可被一筆升級交易移除。免信任的宣稱要成立，**升級必須經過時間鎖（timelock ≥ exit 挑戰窗口）**，否則 W3 全部是安慰劑。

### F5（低，盤點備忘）

- `setWithdrawSigner()` 無事件（[Vault.sol:224](../../foundry/src/Vault.sol)）——簽名者輪換無法被鏈下監控。
- `Registry.registerProvider()` 強制 `pubKey.length == 32`（X25519）——資料層殘留，W1 需改為選填。
- `Solver.fulfillIntent()` 的 `cctpMessageHash` 由 intent 參數自行推導，並非驗證真實 CCTP message——安全性完全依賴 Solver 白名單，屬營運角色可接受，文件需明示。
- Macaroon TTL 上限 3600 秒（YAML `ttlSeconds.maximum`）——這個值在 W3 升格為**安全參數**（exit 窗口下界）。
- `/auth/macaroon` 已收使用者 `signature`，但簽名結構未定義為鏈上可驗證的 EIP-712 typed struct——W3 的挑戰證據格式缺口。
- `ReportUsageRequest.providerSignature` 是 `keccak256(macaroonId + actualAmount)` 裸簽——需升級為 EIP-712 才能作為鏈上爭議證據。

---

## 2. W1 — 純支付介面

**原則**：協議只留三件事——鏈上合約、Macaroon 簽發/結算、規格文件。資料傳輸、加密、服務品質全部出範圍。

### 2.1 合約改動

| 檔案 | 改動 | 說明 |
|------|------|------|
| `Registry.sol` | `pubKey` 改為選填：`require(pubKey.length == 0 \|\| pubKey.length == 32)` | E2EE 降為供應商自選 metadata；**必須在 audit 前定案**（struct 變更） |
| `Registry.sol` | `endpointUrl` / `openapiURI` 保留 | 鏈上註冊表 = 免許可的服務目錄，是純支付定位下仍有價值的發現層 |

### 2.2 後端 / API 改動（`Gateway_interface.yaml`）

| 項目 | 改動 |
|------|------|
| `MacaroonResponse.providerPubKey` | 移除必填，改選填（來自 Registry metadata） |
| `/auth/macaroon` description | 刪除 E2EE 段落；改為引用「結算協議規格」 |
| `/providers/{addr}/openapi` | 保留但標註選填功能（快取層 N 不變） |
| WebSocket | 保留（支付事件推播與資料層無關） |
| 錯誤碼 40016 等 | 不變 |

### 2.3 Provider SDK → 「結算協議規格」

刪除 SDK 中介軟體架構（HTTP 攔截器、E2EE 解密器），改為一份規格 + 參考實作（~100 行）：

1. **驗證**：Gateway 公鑰驗 Macaroon HMAC + Caveats（效期/上限/供應商地址/chainId）——完全本地
2. **回報**：`POST /provider/report`，附 EIP-712 `UsageReport` 簽名（見 §3.2）
3. **回執（Receipt）**：供應商完成服務後回傳簽名回執給客戶端（格式 = `UsageReport`），客戶端留存作為爭議證據。傳輸方式不限。

### 2.4 爭議範圍收窄（三層 Enum 同步：`IDispute.sol` / YAML / `schema.prisma`）

| 現有 DisputeReason | 處置 | 理由 |
|--------------------|------|------|
| `OVERCHARGE` | 保留（可退款） | 可用雙方簽名回執客觀裁決 |
| `SERVICE_NOT_DELIVERED`（新增，取代 SERVICE_OFFLINE/TIMEOUT） | 保留（可退款） | 「已扣款但無供應商簽名回執」可客觀認定 |
| `QUALITY_MISMATCH` | 移除退款資格 → 降為信譽記錄 | 協議看不到流量，無法裁決 |
| `DATA_BREACH` | 移除 | E2EE 出協議，無從裁決 |
| `OTHER` | 移除 | 免審核下 = 濫訴入口 |

---

## 3. W2 — 免審核

### 3.1 API 層（大部分已達成，補完即可）

- 使用者/供應商端點維持純簽名認證，**不引入任何 API key / 註冊審批**。
- `X-Admin-Api-Key` 端點縮減為純營運監控（metrics、solver 管理）；`/disputes/{id}/resolve` 的仲裁者權限改由鏈上 `Dispute.owner` 體現（API 只是代理）。
- 供應商上架流程 = **Indexer 監聽 `ProviderRegistered` 事件自動建檔**（`providerService` 快取只從鏈上事件建構，禁止人工寫入路徑）。`schema.prisma` 的 `Provider` 增加來源標記欄位 `syncedFromChain Boolean @default(true)`。
- 速率限制（Key J）按 `address + IP` 雙維度，防免審核下的濫用。

### 3.2 修 F2：爭議綁定可驗證圈存承諾（合約 + 簽發流程改動）

新增兩個 EIP-712 結構（定義於新檔 `foundry/src/lib/X402Types.sol`，前後端共用 TypeHash）：

```solidity
// 使用者在 /auth/macaroon 時簽署（取代現有的非結構化 signature）
struct LockAuthorization {
    address user;
    address provider;
    bytes32 macaroonId;     // keccak256(uuid string)，沿用現有映射規則
    uint256 maxCap;         // USDC 微單位
    uint256 chainId;
    uint256 expiresAt;      // Macaroon 到期時間
    uint256 nonce;
}

// 供應商回報用量 / 回執時簽署（升級現有的裸簽 providerSignature）
struct UsageReport {
    bytes32 macaroonId;
    uint256 actualAmount;
    uint256 reportedAt;
}
```

`Dispute.openDisputeWithDetails()` 改造：

```
openDispute(
    LockAuthorization calldata auth,
    bytes calldata userSig,        // 使用者簽名（證明圈存承諾真實）
    bytes calldata gatewaySig,     // Gateway 附署（證明 Macaroon 確實簽發）
    DisputeReason reason,
    bytes32 evidenceHash
)
檢查:
  - 驗雙簽（user + gateway attestation key）
  - msg.sender == auth.user
  - disputedAmount 上限 = auth.maxCap（不再由呼叫者自由填寫）
  - block.timestamp <= auth.expiresAt + DISPUTE_WINDOW（如 14 天），防陳年舊帳
```

效果：虛構爭議不可能（需真實雙簽），`autoResolve` 最大損害被限制在單一真實 Macaroon 的 cap 內。

### 3.3 修 F3：解質押與爭議互鎖

`Registry.completeUnstake()` 增加 `require(IDispute(_disputeContract).getProviderActiveDisputeCount(msg.sender) == 0)`。並將 `COOLDOWN_PERIOD` 與 `MAX_EVIDENCE_PERIOD` 的關係文件化為不變式：`COOLDOWN > MAX_EVIDENCE_PERIOD + 仲裁緩衝`。

---

## 4. W3 — 免信任出口

### 4.1 分兩階段的原則

- **v1 現在做**：所有「便宜但事後不可補救」的地基——簽名格式、結算入帳、治理時間鎖、安全常數。
- **v2 之後做**：挑戰賽局本體（ExitManager）、Gateway 自動挑戰服務。

Vault 是 UUPS 可升級，v2 函式可後加；**不可後補的是資料**（歷史 Macaroon 若沒有鏈上可驗簽名，挑戰機制對它們失效）與**存儲佈局/治理**。

### 4.2 修 F1 + exit 地基：結算入帳（Settlement Posting / Netting）

Vault 新增（v1 實作）：

```solidity
bytes32 public constant ROLE_SETTLEMENT = keccak256("SETTLEMENT_POSTER");

/// Gateway 定期（如每小時/每日）把鏈下已結算的淨額批次上鏈
function postSettlementBatch(
    address[] calldata users,
    uint256[] calldata debits,      // 每位使用者本批被扣總額
    address[] calldata providers,
    uint256[] calldata credits,     // 每位供應商本批入帳總額
    bytes32 batchRoot               // 批內 macaroonIds 的 Merkle root（審計錨點）
) external onlyRole(ROLE_SETTLEMENT);
不變式: Σdebits == Σcredits + treasuryFee，逐一檢查 _userBalances[user] >= debit
事件: SettlementPosted(batchId, batchRoot, totalAmount)
```

解決的問題：
1. **F1**：供應商鏈上餘額真實存在，`providerWithdraw` 恢復可用。
2. **帳實相符**：使用者鏈上餘額 ≈ 真實可用餘額（誤差 = 未入帳批次），Gateway「只簽淨額」的自律從無限信任降為單批次上限。
3. **exit 挑戰變小**：挑戰只需覆蓋「最後一批之後」的未結算圈存，證據量有界。

Gas 量級：每批 O(涉及地址數) 次 SSTORE，微支付明細不上鏈（只上 netting 後的淨額 + Merkle root），經濟性可行。

### 4.3 v1 其餘地基（合約）

| 項目 | 改動 | 檔案 |
|------|------|------|
| 安全常數 | `uint256 public constant MAX_MACAROON_TTL = 3600;`（與 YAML 上限鎖定） | `Vault.sol` |
| 簽名者輪換事件 | `event WithdrawSignerUpdated(address old, address new)` | `Vault.sol` |
| Proof 版本化 | `WITHDRAW_TYPEHASH` 加入 `uint256 version` 欄位（或以 EIP-712 domain version 升版策略文件化） | `Vault.sol` |
| exit 槽位預留 | `setAuthorizedContract(ROLE_EXIT, ...)` 沿用現有機制，v2 掛 ExitManager | 無需改碼，文件化即可 |
| 治理時間鎖（修 F4） | 六合約 owner 移轉至 `TimelockController`（延遲 ≥ exit 窗口，建議 7 天）+ multisig proposer | 部署腳本 + 文件 |

### 4.4 v1 地基（後端）

| 項目 | 改動 | 檔案 |
|------|------|------|
| 簽發流程 | `/auth/macaroon` 的 `signature` 定義為 `LockAuthorization` EIP-712；Gateway 以 attestation key 附署 | YAML + 未來 Gateway 實作 |
| 儲存 | `MacaroonTicket` 新增 `userLockSignature String?`、`gatewayAttestation String?`（現有 `gatewaySignature` 是 HMAC，另存 ECDSA 附署） | `schema.prisma` |
| 回報格式 | `providerSignature` 升級為 `UsageReport` EIP-712 | YAML |
| Nonce 域隔離 | `LockAuthorization.nonce` 與 `WithdrawProof.nonce` 共用 `_usedNonces`？**不可**——圈存 nonce 只在挑戰時上鏈。規劃：挑戰時以 `macaroonId` 為天然冪等鍵，不占用出金 nonce 空間 | 設計文件 |

### 4.5 v2 — Exit 協議（本次僅定稿設計，不實作）

```
ExitManager（新合約，經 Vault ROLE_EXIT 授權操作餘額）

參數:
  EXIT_WINDOW = MAX_MACAROON_TTL + CHALLENGE_PERIOD
              = 1h + 47h = 48h（建議值）

狀態機（每帳戶同時最多一筆 exit）:
  requestExit(amount)
    → 記錄 { amount, claimableAt = now + EXIT_WINDOW }
    → event ExitRequested         [使用者/供應商皆可呼叫]

  challenge(exitId, LockAuthorization[] auths, sigs[])
    → 任何人可呼叫（實務上是 Gateway 的自動挑戰服務）
    → 逐一驗雙簽、驗 auth.user == exiter、auth.expiresAt > exit.requestedAt
    → claimable -= Σ maxCap（多扣部分待正常結算後經 postSettlementBatch 歸還）
    → 以 macaroonId 冪等，重複挑戰無效

  finalizeExit()
    → require(now >= claimableAt)
    → 轉出 claimable，繞過 _withdrawSigner   ← 免信任的核心：Gateway 死亡/作惡皆不可阻擋
    → 期間正常的 gateway 簽名出金照常可用（快速通道），exit 是逃生梯不是日常路徑

供應商側:
  finalizeExit 前檢查 Dispute.getProviderActiveDisputeCount == 0
  （與 §3.3 的 Registry 互鎖同一原則）
```

**安全論證**：使用者最壞損失 = 已簽 `LockAuthorization` 的圈存總額（本人授權過的錢）；Gateway 最壞作惡 = 拒簽快速出金（使用者走 48h 逃生梯）+ 拒絕結算入帳（供應商走逃生梯 + 質押金仲裁）。資金被竊需要同時偽造使用者簽名——不可能。

---

## 5. 執行順序與範圍總表

| 階段 | 內容 | 主要檔案 | 相依 |
|------|------|----------|------|
| **P0 文件** | 本規劃併入 Interface Design（改寫 §2/6/9/10，新增 exit 協議節）；Enum 三層同步表更新 | `X402_Interface_Design.md`、YAML | — |
| **P1 合約（一次 audit 範圍）** | F1 結算入帳、F2 爭議雙簽綁定、F3 解質押互鎖、F5 pubKey 選填/事件/常數、X402Types.sol、治理時間鎖部署腳本 | `Vault.sol`、`Dispute.sol`、`Registry.sol`、新 `lib/X402Types.sol` + 全部對應測試（含 invariant test：`Σ balances + treasury == USDC held`） | P0 定案 |
| **P2 後端 Schema/Redis** | `schema.prisma` 加簽名欄位 + `syncedFromChain`；disputeService 加 DB fallback；YAML 全面修訂 | `schema.prisma`、`disputeService.js`、YAML | P1 介面凍結 |
| **P3 Gateway 實作** | 按修訂後 YAML 實作（本來就未動工，直接按新規格寫，**避免返工——這是趕在 Gateway 前定案的最大紅利**） | 新增 `Backend/src/api/` | P2 |
| **P4（v2）** | ExitManager + 挑戰服務 + 監控 | 新合約 + 新 worker | P1 的地基 |

## 6. 決策記錄（2026-07-16 定案）

1. `EXIT_WINDOW` = **48h**（MAX_MACAROON_TTL 1h + 挑戰期 47h）。
2. 結算入帳頻率 = **每小時**。帳實誤差上限 = 單小時結算量。
3. `pubKey` = **選填**（`length == 0 || length == 32`）。
4. 治理時間鎖 = **測試網階段暫緩**。專案目前無上主網計畫，owner 維持 EOA。
   ⚠️ **主網前置條件**：F4（UUPS 即時升級權）未解決前，W3 的免信任宣稱不成立；
   上主網前必須部署 TimelockController（delay ≥ EXIT_WINDOW）並移轉六合約 owner。
