# 代理付款規劃（一）：代管的代理服務與每張憑證確認（2026-12-02，第五版）

> 本文件是實作與審查的依據。基準：`FP` 分支（`76495bb`，與 main 的 `afc71f4` 內容相同）。
> 產品原則見 [AGENTS.md](AGENTS.md)；協議規則以 [協議規格 v3](Backend/docs/Protocol_Spec_v3.md) 為準。
> 委託（自主付款）另見 [AGENT_MANDATE_PLAN_2026-12.md](AGENT_MANDATE_PLAN_2026-12.md)，不在本文件範圍。
>
> 第五版依兩份審查（授權與信任、接縫與可行性）修訂，並經過 double check：程式逐項核對，外部文件逐頁讀過。處理方式見第 12 節。
> **開工順序**：A0 原型驗證（第 9 節）的結果可能改變 A1 的做法，A0 完成後要回頭修訂本文件。

---

## 0. 結論

1. **代理服務由營運方代管**：MCP over HTTPS，加 OAuth。Claude 只能連線提出請求，不持有任何金鑰。
2. **錢從擁有者自己的 Vault 帳戶出**（`exact` 則從擁有者的錢包出）。
3. **每張憑證都要擁有者在主控台以錢包簽名**：
   - `settle402-batch`：簽 `LockAuthorization` 與 `SessionKey`；
   - `exact`：簽 EIP-3009。
   
   **合約與協議都不用改**。只有一項 Gateway 的內部修正：`/auth/*` 的限流方式（第 5 節），它是 A3 的前置條件。
4. **擁有者簽名後授權的範圍**：
   - 就是那一張憑證：供應商、圈存上限、有效期；
   - **只給提出這個請求的那個客戶端使用**；
   - **最壞損失是該憑證的圈存上限**，與實際用量無關（第 2.2 節第 4 點）。
5. **收款方的核對以擁有者瀏覽器本機的清單為準**，不採用代理服務的資料。`exact` 的收款方由代理服務轉述，主控台無法獨立驗證，要揭露。

---

## 1. 決定

| # | 決定 | 日期 |
|---|---|---|
| 1 | Agents 不持有私鑰；由營運方運行代理服務，Claude 只連線 | 12-01 |
| 2 | 先做每張憑證確認；委託拆到另一份規劃 | 12-01 |
| 3 | 通知以主控台的 Web Push 為主 | 12-01 |
| 4 | **部署**：使用者自己的閒置主機（Windows），經 Cloudflare Tunnel 對外 | 12-02 |
| 5 | **已核准的憑證不能跨客戶端沿用**，只限提出請求的客戶端 | 12-02 |
| 6 | ~~常用供應商清單與 exact 的「主機 → 收款地址」表放在擁有者瀏覽器本機~~（12-03 改）**白名單存在代理服務、依擁有者分開**：每筆是地址或網址（主機）二選一，可加暱稱，不分已註冊供應商或外部服務；只用來免除核准時的收款方確認，不限制 Claude 能付給誰 | 12-02，12-03 修訂 |
| 7 | **Email 錢包的核准要 passkey 二次確認**（Privy 的 MFA，見第 2.3 節；A0 驗證）。12-03 修訂：主控台只檢查「已註冊任何 MFA」，可用的驗證方式由 Privy 後台決定 | 12-02 |
| 8 | **`/auth/*` 的限流修正列為 A3 的前置條件** | 12-02 |

實作開始時寫進 AGENTS.md 成為 **D24**（文字見第 8 節）。

---

## 2. 角色與信任

### 2.1 角色

| 角色 | 持有什麼 | 能做什麼 | 不能做什麼 |
|---|---|---|---|
| 擁有者 | 自己的錢包（EOA，D12）；瀏覽器本機的清單 | 入金、簽憑證與會話授權、簽 EIP-3009、出金、Exit、爭議 | — |
| Claude（MCP 客戶端） | 代理服務的 OAuth 存取權杖 | 提出請求；使用**自己請求而核准**的憑證；讀取自己的請求結果 | 簽任何東西；開新的憑證；使用別的客戶端的憑證 |
| 代理服務（營運方） | 會話金鑰（每租戶加密）、OAuth 伺服器、暫存的請求內容、證據 | 轉交待簽請求；以已簽的憑證替該客戶端呼叫供應商；保存證據 | 沒有擁有者簽名時開憑證或付款 |
| 主控台（營運方部署） | 無金鑰 | 顯示待簽請求、重建要簽的內容、呼叫錢包簽名 | 外部錢包：沒有使用者在錢包內按確認就簽不出任何東西（第 2.3 節） |
| Gateway | 照舊 | 照舊 | 照舊 |

### 2.2 擁有者的最壞損失與營運方的信任範圍（要揭露）

1. **一張憑證授權的範圍**：
   - 擁有者簽一張憑證，就授權了「這個供應商、這個圈存上限、這段有效期」，給提出請求的那個客戶端使用；
   - 之後同一張憑證內的呼叫由該客戶端觸發，不再逐次確認；
   - **嚴格模式**：圈存上限等於單次價格，而且**只嘗試一次**，不論成功失敗都不再沿用。
2. **確認綁定的是供應商與金額，不是請求內容**：Claude 實際送出的內容，擁有者在簽名時看不到。
3. **收款方**：
   - `settle402-batch` 的供應商由主控台讀鏈核對（Registry 狀態、質押、註冊時間、`endpointUrl`）；
   - 新註冊、沒有質押或正在解除質押的供應商要擁有者勾選確認；供應商的地址或鏈上登記的主機在白名單內（決定 6）時只顯示警示、不必勾選；
   - **`exact` 的收款地址由代理服務轉述**：瀏覽器受 CORS 限制，讀不到第三方的 402 回應。`payTo` 或端點主機在白名單內就不必確認，否則要求擁有者手動確認；
   - 白名單存在代理服務：殘餘風險是被入侵的代理服務可以改白名單，或對白名單內的主機轉述別的 `payTo`（只以地址列入的項目不受後者影響）。本專題接受這個信任前提（見 AGENT_MANDATE_PLAN_2026-12.md 決定 8）。
4. **供應商可以單方取走整張憑證的上限**：
   - Gateway 與鏈上只檢查回報金額不超過 `maxCap`（`settlementService.js:133-200`、`Vault.sol:316`），不驗 Voucher；
   - 所以**每張憑證的最壞損失等於它的圈存上限**，與實際用量無關；沒用到的憑證（擁有者放棄、裝置當掉）也是如此；
   - 擁有者的追索方式是爭議（第 6.5 節）。代理的花費上限應以「開出的圈存總和」計算（規格 §15 已有此句）。
5. **資料經過營運方**：代理服務暫存並轉送請求內容，看得到請求與回應，E2EE 也只保護到代理服務為止。這是 D24 明列的例外。
6. **OAuth 權杖外洩**：持有者可以：
   - 製造待簽請求（受限流）；
   - 使用**該權杖自己請求並經核准**的憑證剩下的額度；
   - 讀取該權杖提出的請求結果與付款紀錄。
   
   持有者不能使用其他客戶端的憑證，也開不出新的憑證。撤銷權杖會一併停用它核准的憑證。
7. **爭議**：
   - 要由擁有者送交易，需要 **ETH**，而且保證金 `max(0.1 USDC, 爭議金額 × 10%)`（D2）由**錢包裡的 USDC** 支付並先 approve（`Dispute.sol:165`）；Vault 裡的餘額不能拿來付；
   - Voucher 由營運方持有的會話金鑰簽出，爭議中的主要證據是**供應商簽的 Receipt**（第 6.5 節）。
8. **Gateway 被入侵**（附署金鑰外洩，並與供應商串通）：最壞情況同樣是開出的圈存上限總和。這和既有設計相同。
9. **`exact` 沒有爭議與 Exit 保障**（D23）。

### 2.3 錢包與主控台的信任

- **主控台只請求固定白名單內的簽名型別**：`LockAuthorization`、`SessionKey`、`TransferWithAuthorization`、`AuthQuery`、`WithdrawRequest`，以及既有的入金、爭議等合約交易。
  - 絕不請求 `Permit`、`approve`（爭議保證金的 approve 例外，金額由主控台顯示）；
  - 白名單寫進程式並有測試；
  - 這是誠實營運方的承諾，外部錢包使用者仍要自己看清楚錢包顯示的內容。
- **外部錢包**：確認畫面由錢包顯示，營運方控制不了。被入侵的主控台仍可能誘導使用者簽較大的金額，或簽下錯誤的收款方。錢包顯示的是原始整數與十六進位地址，要在主控台與文件中提醒。
- **Email 錢包（Privy 內嵌）**：
  - 要不要跳出確認畫面，由**主控台的程式**（每次呼叫都可覆寫 `showWalletUIs`）與**Privy 後台設定**共同決定；
  - Email 帳號被盜，等於錢包被盜；
  - 同一個瀏覽器裡的自動化（例如 Claude in Chrome）可能直接點下 Privy 頁面內的確認鈕。
- **因此 Email 錢包使用者核准代理付款時，必須先啟用 passkey 二次確認**（決定 7）：
  - 使用 Privy 的 embedded wallet MFA。文件寫明「enrolled 之後，之後的 wallet actions 需要 MFA verification」，涵蓋 signing；
  - passkey 由作業系統的驗證器處理，自動化很難代為完成（需要使用者在場）；
  - **限制，要揭露**：
    - Privy 在同一台裝置完成 MFA 後有 **15 分鐘**免再驗證；
    - 文件沒有寫明 App 自己的程式能否繞過，也沒寫 1.99.1 是否支援。
  - 這三點在 A0 實測，**結果不理想時，Email 錢包不能用來核准代理付款**，只能用外部錢包。
  - 2026-12-02 原始碼分析（第 10 節）：1.99.1 支援 passkey MFA；MFA 在 Privy 的 iframe 強制，App 的程式無法略過；15 分鐘的狀態在登出時清除。主控台要提供「核准後自動登出 Privy」的選項。
  - **2026-12-03 修訂**：主控台拿不到「這次簽名通過了 MFA」的證明，只拿得到簽名；而 Privy 簽名時讓使用者從所有已註冊的方法中選一種。前端寫死「必須有 passkey」既不是強制點，也和 Privy 後台的設定重複。
    因此主控台只檢查「已註冊任何 MFA」（沒有 MFA 時 Privy 簽名不要求驗證，才需要擋下並引導註冊）；**可以使用哪些驗證方式，一律以 Privy 後台的 MFA 設定為準**，使用哪一種由使用者決定。目前後台只啟用 passkey。
    註冊按鈕只在沒有註冊任何 MFA 時顯示（打開 Privy 的 MFA 註冊視窗）；已註冊的人要新增或移除方法，主控台不提供入口。
- **建議**：核准在另一台裝置（手機）或用硬體錢包進行。

### 2.4 Claude 繞不過的原因

Claude 只拿得到權杖，能做的事等同呼叫工具，開不出新的憑證，也用不到別的客戶端的憑證。前提是擁有者的錢包、passkey 與簽名畫面不受 Claude 控制。

---

## 3. 流程

### 3.1 待簽請求的狀態

```
PENDING ──（擁有者在某裝置打開）──▶ DEVICE_LOCKED ──（prepare 完成，記下 macaroonId）──▶ PREPARED
PREPARED ──（簽發成功）──▶ CREDENTIAL_ISSUED ──（SessionKey 交付）──▶ EXECUTING ──▶ DONE | FAILED | UNKNOWN
任一狀態逾時或擁有者拒絕 ──▶ EXPIRED | REJECTED
```

- **DEVICE_LOCKED 有逾時**：prepare 期限加上餘裕。逾時後回到 PENDING，**但若已記下 `macaroonId`**，必須先向 Gateway 確認那張已是 CANCELLED（`/user/:address/macaroons?status=CANCELLED`），或已被這個請求採用，才能讓另一台裝置重新 prepare。這樣不會留下沒人管的孤兒憑證。
- **UNKNOWN**：執行逾時，或送出途中當機。不自動重送，也不用同一個序號改送別的請求；保留證據並停用這張憑證的會話。
- **同一個客戶端對同一個供應商已有可用的憑證時**，不建立新的待簽請求，直接使用既有會話。

### 3.2 `settle402-batch`

1. **Claude 呼叫 `paid_call`**：
   - 代理服務探測供應商的價格，**加密暫存請求內容**，建立待簽請求（PENDING）。內容包括供應商地址、單次價格、建議的圈存上限（嚴格模式下等於單次價格）、方法與路徑、提出請求的客戶端、有效期（預設 15 分鐘）；
   - 發出 Web Push；
   - 工具**最多等待約 90 秒**（以 SSE 每 20～30 秒送一次 keepalive，低於 Cloudflare 的 125 秒）。擁有者在這段時間內完成，就直接回傳結果；否則回 `approval_required`，附上請求編號與**主控台核准頁的連結**。
2. **擁有者在主控台打開請求**，主控台：
   - 把請求鎖定給這個裝置（DEVICE_LOCKED）；
   - 請代理服務**重新探測一次價格**；價格與建立時不同就顯示出來；
   - 讀鏈取得供應商的 Registry 狀態、質押、註冊時間與 `endpointUrl`。主機名稱以鏈上資料為準；不在本機常用清單、或新註冊的，就強警示。
3. **主控台呼叫 `/auth/macaroon/prepare`**：
   - `userAddress` = 擁有者；`ttlSeconds` 預設 **1200 秒**（第 3.4 節）；
   - 立即把回傳的 `macaroonId` 寫回代理服務的待簽請求（PREPARED）；
   - 主控台以**建置時設定的 Vault 位址**自己重建 typed data，不採用 `/meta` 或代理服務提供的；並核對 Gateway 回傳的 `lockAuthorization`：使用者、供應商、`maxCap`、chainId，以及 `expiresAt` 的上下限（以伺服器時間計算）。
4. **擁有者簽 `LockAuthorization`**（Email 錢包要先通過 passkey），主控台**立刻呼叫 `/auth/macaroon` 簽發**：
   - 以 prepare 期限倒數，倒數用 `/meta` 的伺服器時間；
   - 重送時處理 `DUPLICATE_MACAROON`：同一份簽名在憑證已 SETTLED 後重送，會回這個錯誤，不是失敗；
   - 簽發失敗要顯示原因，例如 `INSUFFICIENT_BALANCE`、`RECONCILIATION_HOLD`、`SYNC_DEGRADED`；prepare 前先查餘額。
5. **主控台向代理服務取得一把新的會話金鑰地址**（這時才產生），請擁有者簽 **`SessionKey`**：
   - 只能對這個流程中自己簽發的 `macaroonIdHash` 簽；
   - grant 的 `expiresAt` 不得晚於憑證的期限。
6. **主控台把憑證（`paymentPayload`）與 `SessionKey` 交給代理服務**（Bearer 權杖，第 6.2 節）。代理服務：
   - 以 `sdk/common/credential.js` 驗證憑證，並核對它與待簽請求一致；
   - 執行前**再探測一次價格**，不同就標 FAILED 並回報，不送出；
   - 以 `adoptSession` 建立會話，**立即執行**暫存的請求，保存結果，然後刪除暫存的請求原文。
7. **Claude 以 `approval_status`／`resume_payment` 取得結果**：
   - 兩者都只限提出請求的那個權杖；
   - 結果至少保存 1 小時；
   - `resume_payment` 只取回結果，不會再付一次。

### 3.3 `exact`

- 代理服務轉述的 `payTo` 或端點主機在白名單內就不必確認；否則要求擁有者手動確認。
- 擁有者簽 `TransferWithAuthorization`，款項來自**錢包裡的 USDC**：
  - `validBefore` 要短，例如 5 分鐘；
  - 每份授權只用於原本的那個請求，失敗後就讓它過期，不重用。
- 代理服務在核准時重新探測一次 402，條件改變就要重新簽；接著以 `submitExact` 送出，保存結果與交易雜湊。

### 3.4 時間

| 項目 | 數值 | 依據 |
|---|---|---|
| prepare 到簽發 | 實際 120～180 秒（排程每 60 秒取消逾時的 prepare） | `config.js:197`、`:264`；`expiryCron.js:52-59` |
| 憑證有效期 | 從 prepare 起算，本流程預設 1200 秒 | `issuanceService.js:84-85`；上限 3600 |
| 可用時間 | 有效期 − 供應商提前關閉的 60 秒 − SDK 的 90 秒餘裕 ≈ 1050 秒 | `provider/index.js:225`、`agent/index.js:492` |
| 待簽請求 | 15 分鐘 | — |

主控台全程顯示倒數，並揭露：**簽了但沒用到的憑證，圈存要到期限（到期後 4 小時）才釋放，期間供應商仍可能回報到上限**（第 2.2 節第 4 點）。

---

## 4. 不改合約與協議的依據

| 需求 | 依據（現有程式） |
|---|---|
| 憑證必須由擁有者簽 | `Vault.sol:327`（結算）、`issuanceService.js:166`（簽發） |
| 會話授權必須由付款人簽 | `sdk/common/session.js:55`。擁有者就是付款人 |
| 簽發不需要登入，可以重送 | `issuanceService.js:217-220`（LOCKED 時冪等；SETTLED 後回 `DUPLICATE_MACAROON`） |
| prepare 由伺服器配發 ID 並綁定條件 | `issuanceService.js:225-232` |
| 公開的憑證序列化不含簽名 | `routes/index.js:92-115`。拿不到別人的 `paymentPayload` |
| 擁有者可以不經代理服務取得證據 | `routes/index.js:285-310`：以 AuthQuery 向 Gateway 取得授權、附署與供應商的全部回報 |
| 證據包與供應商自行結算 | 格式不變 |

---

## 5. Gateway 的影響

- **API、資料表、合約都不改**。
- **限流修正（A3 的前置條件）**：目前 `/auth/macaroon/prepare` 與 `/auth/macaroon` 在驗簽前，就以請求中宣稱的地址為鍵限流（`middlewares/index.js:86-95`；驗簽在 `issuanceService.js:162-167`）。任何人只要知道擁有者的地址，就能耗盡他的配額，讓每張憑證確認的流程停擺。
  - **修法**：驗簽前只以 IP 為鍵限流；驗簽後以簽名者為鍵（既有的 `assertVerified`）；
  - 這是內部行為的修正，API 不變；要有回歸測試。
- **代理服務的讀取**：
  - 代理服務在同一台主機，以 `localhost` 呼叫 Gateway。因為 `TRUST_PROXY=loopback`，它的請求全部落在 `ip:127.0.0.1` 這個桶，所有租戶共用；
  - 讀取一律**快取**（以擁有者為鍵，TTL 以秒計），並估算租戶數的上限；
  - 實測不夠時，再另案設計代理服務的讀取配額（屬 Gateway 變更），觸發條件寫進 TODO。

---

## 6. 代理服務

### 6.1 部署（決定 4）

- **位置**：使用者自己的閒置主機（Windows），與 Gateway、PostgreSQL、Redis 同一台。依 2026-12-01 起的常駐方式（[ops/windows/README.md](ops/windows/README.md)），**以 WinSW 包成 Windows 服務 `X402-Agent`**，不用 Docker：
  - 服務清單與相依寫進 `ops/windows/common.ps1`，日常操作沿用 `services.ps1`；
  - 資料庫用 `X402-Postgres`（`127.0.0.1:25432`）裡**另一個 database**，有自己的 Prisma schema 與帳號；
  - 每條連線強制 session 時區為 UTC（比照 `Backend/src/core/db.js` 的 `pgAdapterConfig`；代理服務不能引用 `Backend/src`，要自己實作並測試）；
  - 監聽埠只綁 `127.0.0.1`，且在作業系統臨時埠範圍（49152–65535）之外；
  - Docker 只留給整合測試。
- **對外**：經 Cloudflare Tunnel，**使用同一個註冊網域下的子網域**（例如 `agent.<網域>`），和主控台同站：
  - 代理服務的 `/.well-known/oauth-*` 與 `/mcp` 在自己的主機名下，不會和前端的路由衝突；
  - 主控台呼叫代理服務用 **Bearer 權杖**（存在記憶體），不用 cookie，避開 Safari 與 iOS PWA 的第三方 cookie 限制；CORS 只允許主控台的 origin。
- **可連性**：Cloudflare 的 WAF、Bot Fight Mode 不得擋下 Anthropic 的出口 IP（`160.79.104.0/21`）。授權伺服器也必須讓這段 IP 連得到。
- **對外連線控制（SSRF）**：Registry 不驗證 `endpointUrl`（`Registry.sol:95-137`），任何人都能註冊供應商，代理服務又會在擁有者核准前就去探測。而它和 Gateway、資料庫在同一台主機，所以這是必要元件：
  - DNS 解析後，擋下 loopback、私有網段、link-local、保留網段，以及 `host.docker.internal`；**連線時以解析到的 IP 為準**，防止 DNS rebinding；
  - 只連 80 與 443 埠；不跟隨 redirect（既有 `redirect: "error"`）；
  - 回應大小與時間設上限；
  - 代理服務是主機上的原生行程，沒有容器的網路隔離，**應用層的檢查是唯一的防線**，要寫明這個限制。可選的加強：給 `X402-Agent` 一份獨立的 `node.exe`，以 Windows 防火牆對這個程式封鎖連往 loopback 以外的私有網段（其他 X402 服務共用的 `node.exe` 不受影響）。
- **金鑰**：會話金鑰以每個租戶的資料金鑰做信封加密後存進資料庫。
  - 在這台主機上，資料金鑰的主金鑰以本機加密檔保存；**備份要包含它，並與資料庫備份分開存放**；
  - 會話金鑰在 `expiresAt` 加上回報寬限後銷毀（第 6.5 節）。
- **營運**：資料庫備份、監控與告警、事件應變。CI 新增代理服務的 job；`test/unit/sdk.test.js` 的邊界檢查要涵蓋 `agent-service/`（不得 require `Backend/src`）。

### 6.2 登入與 OAuth

**依 Claude connector 的官方文件**（https://claude.com/docs/connectors/building/authentication.md）：

- **客戶端註冊**：先只做 DCR。CIMD 要等 SDK 伺服器端支援後再評估；Claude 在 metadata 沒宣告 CIMD 時會改用 DCR。
- **redirect**：
  - claude.ai、Desktop、mobile 一律是 `https://claude.ai/api/mcp/auth_callback`；
  - Claude Code 用 loopback（`localhost` 與 `127.0.0.1`，任意埠）。
- **未授權**：一律回 **401**，並帶 `WWW-Authenticate: Bearer resource_metadata="…"`（回 200 時，Claude 不理會這個標頭）。
- **metadata**：
  - protected resource metadata 的 `resource` 要**完全等於**使用者輸入的 URL，含路徑；
  - `authorization_servers` 只會用第一筆；
  - 授權伺服器要提供 RFC 8414 的 metadata；
  - discovery、registration、token 端點 10 秒內回應，refresh 30 秒內。
- **權杖**：使用不透明字串並查資料庫，才能立即撤銷，不使用 JWT；公開客戶端的 refresh token 要輪替。
- **授權頁放在主控台**：代理服務的 `authorization_endpoint` 轉址到主控台，擁有者以 SIWE 登入後同意，主控台再回送給代理服務。

**主控台登入只用 SIWE**（EIP-4361：nonce、domain、chainId、有效期），由代理服務在伺服器端驗證，之後發 Bearer 權杖給主控台。不用 Privy token，因為同一個 Privy 使用者可能有多個錢包。

**客戶端的顯示**：DCR 每次重新連線都會註冊新的客戶端，而客戶端自報的名稱不可信。主控台依「redirect 的主機加上建立時間」列出客戶端，定期清掉沒在用的。實際上只分得出 claude.ai 與本機 Claude Code 兩類。

**撤銷**：撤銷某個權杖，就停用它核准的憑證與會話（決定 5）；撤銷整個代理設定檔，就停用全部。

**限流**：待簽請求的數量以權杖為鍵，**另外以擁有者為鍵設總量上限**，避免動態註冊產生大量客戶端來疲勞轟炸擁有者。

### 6.3 工具

工具層**要重寫**：既有的 `examples/agent-mcp` 直接讀 `agent.sessions`、以本機檔案記帳、以單一行程排隊，不適合代管。只沿用輸入驗證（`inputs.js`）與外部內容的截斷。工具結果的上限：claude.ai 約 150,000 字元，Claude Code 25,000 tokens。

| 工具 | 行為 |
|---|---|
| `wallet_status`、`list_providers`、`quote_call`、`list_sessions`、`get_receipts`、`spending_history` | 不花錢。範圍只限**這個權杖**自己的會話與紀錄；餘額讀快取 |
| `paid_call` | 這個客戶端對這個供應商有可用的會話就照常呼叫；否則建立待簽請求並等待（第 3.2 節第 1 步） |
| `pay_x402` | exact 付款，一律需要擁有者簽 EIP-3009 |
| `approval_status`、`resume_payment` | 只限提出請求的那個權杖；取回結果，不會再付一次 |

**MCP tasks**：claude.ai 在 protocol revision 2026-07-28 支援 tasks，可以讓長時間的工作自動取回結果。SDK 1.32.2 是否支援尚未確認，列為 A0 的選做項目。

### 6.4 SDK 的改法

依第 3.2 節，簽名全部在主控台完成，SDK 不需要「非同步簽名者」。要加的是以下幾項，仍只依賴 ethers 與 Node 內建模組：

- **建構參數**：`payer`（地址）、唯讀的 `provider`（RPC），`signer` 改為可選，和 `wallet` 分開。
- **`adoptSession(provider, { paymentPayload, accepted, grant, sessionSigner, price, maxCap, expiresAt })`**：匯入主控台簽發的憑證與會話授權，並以 `sdk/common/credential.js` 驗證。
- **`buildExact(url)`**：回傳付款條件與要簽的 typed data。
- **`submitExact(url, payment)`**：送出已簽的授權。
- **會話儲存介面**（比照 `sdk/provider/store.js`）：
  - 以 **`macaroonId`** 為鍵；另外記錄「每個客戶端與供應商目前用哪一張」；
  - 預設是記憶體，並保持既有 `agent.sessions`、`sessionWallet` 的行為；代管模式的資料庫實作放在 `agent-service`。
- **證據不隨會話刪除**：會話被拒或被取代時，票根與 Voucher 要先存進證據，不能像現在一樣一起丟掉（`agent/index.js:486`、`:580`）。

**三條自動路徑用既有設定就能關閉**，代管模式固定這樣設，不需要新增開關：
- `allowNewSession: false`；
- `exact.enabled: false`；
- `topUp.mode: "none"`。

注意 `allowNewSession: false` 會在探測前就拋錯，所以建立待簽請求要先另外呼叫 `quote()`。

**並行與當機（代理服務）：**
- 每張憑證一個資料庫鎖（PostgreSQL advisory lock），持鎖時間涵蓋整個對供應商的請求（`handlerTimeoutMs` 預設 60 秒）；
- 送出 Voucher 前先寫入「進行中」；重啟時，有進行中紀錄的會話一律停用並保留證據，不猜序號（UNKNOWN）。

**相容性**：要一併檢查並在需要時修改：
- `x05-agent-loop.test.js`、`agent-quote.test.js`、`sdk-exact.test.js`；
- `examples/agent-mcp` 的 `runtime.js:68`（遮蔽機制會讀 `sessionWallet.privateKey`）與測試輔助。

**停用會話的訊號**：
- 以 `latest` 用 `eth_getLogs` 依 `account` topic 監看 **ExitManager** 的 `ExitRequested`，並處理 `ExitCancelled`（取消後可以恢復）；要注意重組；
- 讀取餘額的 `deficit`；
- 權杖撤銷。

注意 RPC 的節流（公開端點約每秒 3 次就會遇到 429）。停簽 Voucher 只是止血，不會降低曝險：供應商仍可以回報到上限。

### 6.5 爭議證據

- **保存的內容**：每張憑證的 `SessionKey` 授權、所有 Voucher 與 Receipt、請求與回應的雜湊、執行結果。
- **證據包格式**：依 RFC 8785（JCS）序列化，雜湊是 `keccak256(JCS 的 UTF-8 位元組)`；寫成規格，前端與代理服務共用向量。這要和爭議頁既有的 `evidenceHashOf`（`frontend/libs/protocol.ts:227-231`，NFC 正規化文字後取 keccak）分開，並寫清楚兩者的關係。
- **保存期限以鏈上事件為準**：
  - 已上鏈：觀察到的 `postedAt` + 72 小時 + `evidencePeriod`（部署預設 2 天，最長 7 天）+ 7 天（仲裁逾時）；
  - 有爭議：保存到鏈上觀察到結案為止。爭議不會自動結案；
  - 沒上鏈：保存到 VOID 或期限確認之後。
- **擁有者取得證據的方式**：瀏覽器沒有可靠的背景下載，所以改成三種做法：
  1. 主控台開啟時，同步到瀏覽器本機（IndexedDB），並提示匯出成檔案；
  2. 爭議窗口快到期時，以推播提醒下載；
  3. 代理服務保存到上述期限。
  
  另外，擁有者可以不經代理服務，以 AuthQuery 向 Gateway 取得授權、附署與供應商的全部回報。
- **會話金鑰的銷毀**：在 `expiresAt` 加上回報寬限後銷毀，營運方之後就不能再補簽 Voucher。Voucher 的雜湊在產生時就同步到擁有者端（主控台開啟時）。
- **爭議頁**：先檢查擁有者有沒有 ETH、錢包裡有沒有足夠的 USDC 保證金與 approve。

### 6.6 待簽請求

- 條件由服務依實際探測結果組出；Claude 寫的理由標示為不可信，並截斷長度。
- **請求原文必須加密暫存**，到執行完成就刪除：E2EE 的封裝與 Voucher 的 `requestHash` 都綁定 `macaroonId` 與序號，要到執行時才能組。長期是否保存另外決定（第 11 節第 3 點）。
- MCP 的確認表單不算授權，最多用來提醒擁有者。

### 6.7 通知

- **Web Push**：主控台要新增 manifest 與 service worker，目前都沒有。
  - iOS 需要 16.4 以上，而且必須把主控台加入主畫面（`display: standalone`），只能在使用者操作時請求通知權限（https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/）；
  - 從主畫面開啟的 PWA 和 Safari 的儲存是分開的，要在 PWA 裡重新登入 Privy 與 SIWE。
- **代理服務**：VAPID 金鑰；保存訂閱，並在推播服務回 404 或 410 時清除；容許對推播服務的對外連線（第 6.1 節的 SSRF 規則要允許這些主機）。
- **通知內容**只有「有新的待簽請求」與金額，不含請求本文。
- Email 或 Telegram 留作日後選項。

---

## 7. 主控台

1. **登入**：SIWE，取得代理服務的 Bearer 權杖。
2. **路由**：
   - 新增「代理設定檔」「待簽付款」頁，加進 `consoleNav`，並支援推播的深層連結（`/approvals?id=`）；
   - 更新 `frontend/docs/STRUCTURE.md`；
   - 既有的 `/agents`（本機的代理錢包）改標「自架模式」；「代理」一詞在兩種模式下的意思不同，介面文字要區分。
3. **代理設定檔**：建立、命名、連接 Claude（OAuth 授權頁）、撤銷權杖、開啟 Web Push。
4. **白名單**（決定 6，12-03 修訂）：Claude 代理頁的卡片，地址或網址二選一加暱稱，存在代理服務（`/console/allowlist`）；取代原本的瀏覽器本機清單。
5. **待簽付款**：照第 3 節。內容包括：倒數、嚴格模式、鎖定、價格變動提示、強警示、passkey（Email 錢包）。
6. **typed data 與向量**：前端新增 `LockAuthorization`、`SessionKey`、`TransferWithAuthorization` 的建構函式（目前只有 `ReceiveWithAuthorization`，見 `frontend/libs/protocol.ts:70-181`）。向量比對的範圍：
   - `LockAuthorization`：Solidity、後端、SDK、前端；
   - `SessionKey`：SDK、前端，它只存在於鏈下協議；
   - `TransferWithAuthorization`：SDK、前端、Gateway 的 exact。
7. **證據**：同步、匯出、推播提醒（第 6.5 節）。
8. **錢包**：
   - 白名單內的型別（第 2.3 節）；
   - 唯讀檢視或連錯鏈時不能簽；
   - 合約錢包不支援（D12）；
   - Email 錢包要 passkey，並顯示第 2.3 節的揭露；
   - 建議用外部錢包或另一台裝置；
   - 手機上的外部錢包：設定 `walletConnectCloudProjectId`，目前沒有設定。
9. 文字照既有慣例用 `t()` 並補英文；手機寬度可用。

---

## 8. D24 草案（實作開始時寫進 AGENTS.md）

> D24（2026-12-xx）：代管的代理服務，以擁有者簽名逐張授權。
> - 代理（Claude 等）只能連到代管的代理服務提出付款請求。
> - 每張憑證由擁有者以錢包簽 `LockAuthorization` 與 `SessionKey`，`exact` 則簽 EIP-3009；不改合約與協議。
> - 已核准的憑證只限提出請求的客戶端使用。
> - 代理服務由營運方代管，部署在營運方主機，經 Cloudflare Tunnel 對外，使用獨立的資料庫，不持有擁有者的金鑰。
> - 這是使用者要求的產品範圍例外：代理服務會暫存並轉送付費呼叫的請求內容。邊界如下：
>   - 只處理由工具觸發、付給 Registry 登記的供應商（或擁有者清單內的 exact 主機）的付費呼叫，不提供一般的資料代理；
>   - 不併入 `Backend/src`；
>   - Gateway 與合約不依賴它；
>   - 對外連線有 SSRF 防護。
> - Email 錢包核准代理付款時必須啟用 passkey 二次確認；它對主控台與 Privy 的信任仍涵蓋整個帳戶，要揭露。
> - 自架模式（`Backend/examples/agent-mcp`）保留為參考實作。
> - 自主付款（委託）另見 AGENT_MANDATE_PLAN，尚未採納。

---

## 9. 階段與驗收

### 9.1 階段

| 階段 | 內容 |
|---|---|
| **A0 原型驗證**（先做，結果回填本文件） | 1. **連線與 OAuth**：在選定的子網域上經 Tunnel 架最小的代理服務（MCP SDK 1.32.2 的 Streamable HTTP 加 auth router，只做 DCR）。用 claude.ai、Claude Desktop、Claude Code 實際連線，驗證：401 探索、`resource` 相符、refresh 與輪替、撤銷後重連、Cloudflare 不擋 Anthropic 的 IP、等待 90 秒加上 SSE keepalive<br>2. **手機簽名**（風險最高）：<br>• iOS（主畫面 PWA）與 Android：安裝、推播、點通知進核准頁、在 PWA 內登入 Privy 與 SIWE<br>• 以 WalletConnect 外部錢包在倒數內完成兩次簽名<br>• **Email 錢包加 Privy passkey MFA**：1.99.1 是否支援、App 能否略過、15 分鐘免驗證的影響<br>3. **SDK**：`adoptSession`、以 `macaroonId` 為鍵的存放、資料庫鎖、進行中紀錄；以 x05 的框架模擬主控台，測並行、中途終止、價格改變<br>4. **SSRF 防護**：loopback、私有網段、DNS rebinding、`host.docker.internal`<br>5. （選做）MCP tasks |
| A1a | SDK 介面、會話存放、執行工作；以 Claude Code 的最小授權串起來 |
| A1b | OAuth 授權伺服器、撤銷、客戶端清單 |
| A1c | Web Push、證據保存與銷毀 |
| A1d | SSRF 防護、部署（Windows 服務 `X402-Agent`、Tunnel 的子網域 ingress）、備份、監控 |
| A2 | 主控台：依路由拆分（登入與設定檔、白名單、待簽付款與證據）；證據包規格與共用向量 |
| **G1** | **Gateway 限流修正**（第 5 節），A3 的前置條件 |
| A3 | 測試網驗收（不需要重新部署）：真正的 Claude Code、Claude Desktop、claude.ai 連線提出付款，擁有者在手機收到通知並簽名；外部錢包與 Email 錢包（含 passkey）都要測 |

### 9.2 驗收

| 編號 | 標準 |
|---|---|
| AC-1 | 沒有擁有者的簽名，任何路徑都開不出憑證、付不出錢：<br>• `paid_call`、`pay_x402`<br>• 既有會話被拒後的重試<br>• 只收 exact 的供應商<br>• 餘額不足時的自動補充 |
| AC-2 | 權杖只能使用**自己請求並核准**的憑證；不能用其他客戶端的。撤銷後立即無法使用，它核准的憑證與會話也停止 |
| AC-3 | 嚴格模式的憑證只嘗試一次，不論成敗 |
| AC-4 | 同一個待簽請求在兩個裝置打開，只綁定一張憑證；鎖定逾時後，要確認前一張已取消才能重新 prepare |
| AC-5 | 價格在建立、prepare、執行之間改變時被偵測，不會讓憑證因為 Voucher 金額不符而作廢 |
| AC-6 | 並行呼叫與送出途中當機，不會讓序號錯亂；當機後標為 UNKNOWN 並保留證據 |
| AC-7 | 以手機錢包（WalletConnect）在倒數內完成簽名；Email 錢包的簽名要求 passkey |
| AC-8 | 證據包可依規格由第三方重算雜湊；主控台開啟時同步到本機；會話金鑰在期限後銷毀 |
| AC-9 | typed data 向量依第 7 節第 6 點的範圍一致 |
| AC-10 | 攻擊清單，每一項都要失敗或被警示：<br>• 偷用權杖使用別的客戶端的憑證<br>• 被入侵的代理服務換掉供應商或 exact 的收款方（主控台以鏈上資料警示；不在白名單內就要擁有者確認）<br>• 以大量待簽請求疲勞轟炸（以權杖與擁有者限流）<br>• 以他人地址完成 SIWE 或 OAuth<br>• SSRF：探測 loopback、私有網段、DNS rebinding<br>• 他人耗盡擁有者的 prepare 或簽發配額（G1 之後） |
| AC-11 | OAuth 符合 Claude connector 文件的要求：401、`resource`、redirect、10 秒；claude.ai、Desktop、Claude Code 實際連線成功 |
| AC-12 | 文件揭露第 2.2、2.3 節全部項目 |

---

## 10. 依據的外部文件（2026-12-02 讀取）

| 文件 | 確認的內容 |
|---|---|
| https://claude.com/docs/connectors/building/authentication.md | DCR 與 CIMD 都支援；redirect；401 加 `resource_metadata`；`resource` 完全相符；只用第一個授權伺服器；Anthropic 出口 `160.79.104.0/21`；端點 10 秒，refresh 30 秒 |
| https://claude.com/docs/connectors/building/index.md | claude.ai 與 Desktop 工具呼叫 240 秒；結果約 150,000 字元；Claude Code 25,000 tokens |
| https://developers.cloudflare.com/fundamentals/reference/connection-limits/ | Proxy Read Timeout 125 秒；經 Tunnel 時取較短者 |
| https://docs.privy.io/guide/react/wallets/embedded/mfa、…/mfa/verify/overview.md | 可以登記 passkey、TOTP、SMS 作為 MFA；enrolled 之後，wallet actions（含 signing）需要 MFA；同一台裝置 15 分鐘免再驗證；**沒有寫明 App 能否略過，也沒寫版本需求** |
| https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/ | iOS 16.4 以上；必須加入主畫面；只能在使用者操作時請求權限 |

**實測（2026-12-02，cloudflared 2026.11.2 的 quick tunnel，`trycloudflare.com`，測試伺服器不含任何資料，測完即關閉）：**

| 項目 | 結果 |
|---|---|
| 來源 IP | 帶 `Cf-Connecting-Ip` 與 `X-Forwarded-For`（真實用戶端 IP），origin 看到的連線來自 `127.0.0.1`；所以 `TRUST_PROXY=loopback` 時 `req.ip` 是真實用戶端 IP |
| 401 與 `WWW-Authenticate` | 原樣送達 |
| 130 秒沒有任何輸出 | 125 秒時 Cloudflare 回 **524**，與文件相符 |
| SSE 每 20 秒一筆、共 140 秒 | 沒有逾時，但 **quick tunnel 把整段緩衝到結束才一次送出**，用戶端看不到中途的事件 |

結論：quick tunnel 可以用來測 OAuth、401 探索與 claude.ai 的連通；**SSE 與 keepalive 的行為必須在正式的 named tunnel（使用者網域）上測**。

**同日以 named tunnel 重測**（測試用 tunnel `x402-agent-test`，`agent-test.foodpenguin.space`，從開發機啟動，測完即停止）：

| 項目 | 結果 |
|---|---|
| 來源 IP、401 標頭 | 同上 |
| 130 秒沒有任何輸出 | 125 秒時回 **524** |
| SSE 每 20 秒一筆、共 140 秒 | **每一筆都即時送達**（間隔 20 秒），整段 140 秒沒有被切斷 |

結論：第 3.2 節的「工具最多等待約 90 秒，以 SSE 每 20～30 秒送 keepalive」在 named tunnel 上可行；不能讓回應超過 125 秒沒有任何輸出。

**A0 第 1 項：claude.ai 實際連線（2026-12-02）**

環境：代理服務骨架（`Backend/agent-service`，MCP SDK 1.32.2，無狀態 Streamable HTTP）跑在開發機，經測試 tunnel 對外；資料庫是本機整合測試用的 Postgres；同意頁是臨時的測試頁，以隨機產生的測試錢包簽 SIWE（不含資金）。使用者在 claude.ai 新增 custom connector、連線兩次（第二次是中斷後重連）；另從 Claude Code（Desktop 的 Code 分頁，connector 由帳號同步）呼叫一次工具。

| 項目 | 結果 |
|---|---|
| 來源 IP | `160.79.106.x`，在 Anthropic 公布的 `160.79.104.0/21` 內；Cloudflare 沒有擋 |
| 探索 | `POST /mcp` 401 → protected resource metadata → 授權伺服器 metadata，UA `python-httpx` |
| DCR | 201；**每次重新連線都註冊新的客戶端**（第 6.2 節的預期成立） |
| 授權與同意 | `/oauth/authorize` 302 → 同意頁 → 同意 → 轉回 claude.ai |
| 換權杖 | 200（47～68 毫秒） |
| MCP | UA `Claude-User`；`initialize`（`2025-11-25`）→ `notifications/initialized` → `tools/list`、`tools/call wallet_status` 都成功，工具拿到正確的擁有者與 clientId |
| 400 的原因 | 每次連線的第一個請求是 **`server/discover`，協定版本 `2026-07-28`**；SDK 1.32.2 不支援這個版本，回 400，claude.ai 隨即退回 `2025-11-25` 的 `initialize`。功能不受影響 |
| 回應時間 | 全部在 70 毫秒內，遠低於 10 秒的要求 |

| refresh | 在測試庫把存取權杖設為過期後呼叫：`/mcp` 回 401（`invalid_token`）→ `/oauth/token` 以 refresh token 換新（200）→ 重送原請求成功；舊的 refresh token 已被輪替 |
| 撤銷 | 在測試庫撤銷該客戶端全部權杖（等同主控台的撤銷）後呼叫：401 → refresh 回 400 → Claude 回報「使用者需要從 connector 設定重新連線」，不再重試 |

**Claude Desktop 的 Chat 分頁與獨立的 Claude Code CLI（2026-12-02）**

環境：代理服務只啟動身分層（記憶體儲存，只有佔位工具 `wallet_status`），經測試 tunnel 對外；同意頁同上。服務重新啟動過，先前的授權全部失效，所以兩邊都走完整的重新授權。

| 項目 | Claude Desktop（Chat 分頁） | Claude Code CLI 2.1.333（終端機） |
|---|---|---|
| 連線來源 | Anthropic 的伺服器（`160.79.106.x`），DCR 與換權杖的 UA 是 `python-httpx`，MCP 的 UA 是 `Claude-User` | 使用者自己的電腦；探索與 DCR 的 UA 是 `Bun`，MCP 的 UA 是 `claude-code/2.1.333` |
| DCR 與授權 | 一次 DCR（201），瀏覽器同意後換權杖 200 | 一次 DCR（201），瀏覽器同意後經 loopback redirect 換權杖 200 |
| MCP | `initialize`（`2025-11-25`）→ `tools/list` → `tools/call wallet_status` 都是 200 | 同左；另有一次 `GET /mcp` 回 405（客戶端試著開 SSE 串流，無狀態模式不提供，符合規格），不影響後續 |
| `server/discover` | 每次連線先送 `2026-07-28` 的 `server/discover`，回 400 後退回 `initialize`（與 claude.ai 相同） | 同左 |

觀察：
- Desktop 的 connector 與 claude.ai 同一個帳號設定：授權時只有一次 DCR，之後同一秒內有多個 `Claude-User` 連線各自 `initialize`（推測是同帳號開著的多個 Claude 介面），用的都是**同一個 OAuth 客戶端**，也就是同一個授權家族。所以「不跨客戶端共用憑證」（決定 2）的邊界是「帳號的 connector」，不是「Claude 的介面」；這幾個介面之間的會話是共用的。CLI 自己註冊客戶端，是另一個家族。
- 三種客戶端的回應時間都在 20 毫秒內。

**MCP SDK 版本**：`@modelcontextprotocol/sdk` 的最新版就是 1.32.2，不支援 `2026-07-28`。新的 v2 套件（`@modelcontextprotocol/server`、`@modelcontextprotocol/core` 2.4.0，2026-10-23）支援 `2026-07-28`、`server/discover` 與 tasks。所以第 6.3 節的 MCP tasks 用 1.32.2 做不到；要用就得改用 v2，API 不同，要另外評估（第 11 節第 6 點）。在那之前，長等待一律走「等待約 90 秒加 SSE keepalive，之後回 `approval_required`，以 `approval_status`／`resume_payment` 取回」。

**Privy 1.99.1 的 MFA：原始碼分析（2026-12-02，`frontend/node_modules/@privy-io/react-auth/dist`）**

| 問題 | 結論與依據 |
|---|---|
| 1.99.1 是否支援 passkey MFA | 支援。`useMfaEnrollment` 有 `initEnrollmentWithPasskey`／`submitEnrollmentWithPasskey`，`useMfa` 有 `promptMfa`／`init`／`submit` |
| MFA 在哪裡強制 | **在 Privy 的 iframe（Privy 的網域）**。簽名一律以 postMessage 送 `privy:wallets:rpc` 進 iframe；`embedded-wallets/invokeWithMfa.js` 先不帶 MFA 呼叫，iframe 回 `missing_or_invalid_mfa` 才請使用者驗證再重試（最多 4 次，等候 5 分鐘）。主控台的程式拿不到 iframe 內的金鑰，也偽造不出 passkey 的驗證結果，所以**App 的程式無法略過 MFA**。這是由架構推得；iframe 與伺服器的程式看不到，A0 仍要實測 |
| `noPromptOnMfaRequired` | 只決定由誰顯示 MFA 畫面（Privy 的或 App 自己的），不影響是否要求 |
| 取消 MFA | `unenrollMfa` 以「先驗證」模式呼叫，必須先通過 MFA 才能移除 |
| passkey 在哪個網域驗證 | 在主控台自己的頁面執行 WebAuthn（`@simplewebauthn/browser` 的 `startAuthentication`），`relyingParty` 是 `window.origin`。passkey 綁定主控台的網域；測試網域與正式網域的 passkey 不能共用；主畫面 PWA 與瀏覽器同源，可以共用 |
| 15 分鐘免再驗證 | 客戶端程式沒有這個計時，是 iframe／伺服器端的狀態。**登出時 SDK 會呼叫 `clearMfa` 清掉**（`logout` 內呼叫 `privy:mfa:clear`）；`clearMfa` 不是公開 API |

對設計的影響：
- passkey MFA 可以作為 Email 錢包核准的前提（決定 7），A0 只需實測確認，不用另外找替代方案。
- **殘餘風險**：一次核准後的 15 分鐘內，同一個瀏覽器的自動化（例如 Claude in Chrome）若能在主控台頁面觸發簽名並點下 Privy 的確認畫面，就不需要 passkey。緩解方式：
  1. 建議在另一台裝置（手機）核准；
  2. 主控台提供「核准後自動登出 Privy」的選項（登出會清掉 15 分鐘的狀態），代價是下次要重新登入。
     預設值（2026-12-03 手機實測後修訂）：電腦的瀏覽器預設開啟；手機上從主畫面開啟的 App（standalone，且是 iOS 或觸控為主）預設關閉。
     原因：要防的是同一個瀏覽器裡能操作畫面的自動化，手機的主畫面 App 裡沒有這類程式；而每次核准後都登出，下一筆就要重新收 Email 驗證碼登入、重新 SIWE，實測體驗太差。使用者明確設定過的偏好優先。
     同時修正：錢包登出（含自動登出）不再撤銷這台裝置的推播訂閱，只有換帳戶或按代理服務的「登出」才撤。否則自動登出之後，下一筆待簽請求收不到通知。通知不含金額、供應商或請求內容，保留訂閱不增加任何權限。
     自動登出的時機是**憑證交付給代理服務之後**（不是簽完就登出），而且自動登出後，主控台對代理服務的登入只保留到這個流程停下（輪詢到結果、失敗或離開頁面）為止，之後錢包仍是登出狀態就照常結束；否則交付或輪詢會因登入被結束而失敗，一張憑證要登入三次（2026-12-03 實測）。不無限期保留：已登出錢包的電腦若仍有可用的代理服務登入，就能同意新的 OAuth client，抵銷自動登出的目的（2026-12-03 code review）；
  3. 照第 2.3 節揭露。
- 被入侵的主控台可以用假的理由觸發 passkey 驗證，這屬於「信任主控台」的既有揭露範圍。
- A0 的實測項目改為：
  1. 在 Privy 後台啟用 passkey 作為 MFA 方式並登記（後台已啟用，2026-12-02：Transaction MFA 開啟、方法只有 Passkey、Cache duration 15 分鐘；使用者登記 passkey 尚待手機實測）；
  2. 確認簽名一定跳出 passkey；
  3. 取消 passkey 時簽名失敗；
  4. 確認 15 分鐘內的行為；
  5. 確認登出後要重新驗證。

文件沒有寫明、本文件不採用的說法：Free 方案只能加一個 connector；Team 只有 Owner 能加。

---

## 11. 待決事項

2026-12-03 使用者決定第 2～6 點依建議處理；第 1 點是 A0 的實測結果，待手機實測。另確認：同一家族對同一供應商已有可用的非嚴格憑證時，預設的嚴格 `paid_call` 直接沿用它、不建立新的待簽請求（第 3.1 節），維持現行行為並寫進代理服務 README。

1. **A0 的結果**：Privy passkey MFA 是否可用、App 能否略過；手機簽名能否在倒數內完成；OAuth 在三種客戶端的實際行為。結果不理想時，對應的設計要修改。
2. **代理服務的讀取配額**：實測不夠時，何時改 Gateway。

   **已定案（2026-12-03）**：先不改 Gateway；A3 實測讀取配額，不夠時再提出。
3. **請求與回應原文的長期保存**：暫存是必要的；長期要不要保存、保存多久另外決定。

   **已定案（2026-12-03）**：不長期保存。維持現行的暫存：結果保存 `RESULT_RETENTION_SECONDS`（預設 2 小時），已結束的請求不含內容保留 `REQUEST_RETENTION_SECONDS`（預設 7 天）；證據包另依第 6.5 節保存。
4. **爭議的 gas 與保證金**：擁有者要有 ETH 與錢包裡的 USDC。要不要以合約變更支援代送爭議，留到委託規劃一起討論。

   **已定案（2026-12-03）**：不做代送爭議（與規劃（二）第 10 節第 4 點相同）；介面預檢擁有者的 ETH 與錢包 USDC，不足時警示。
5. **網域名稱**：代理服務子網域的實際名稱（測試用的是 `agent-test.foodpenguin.space`）。

   **已定案（2026-12-03）**：正式子網域用 `agent.foodpenguin.space`（第 6.1 節的 `agent.<網域>`）；Tunnel 的 ingress 於 A1d 部署時設定。
6. **MCP SDK v2**：要不要從 `@modelcontextprotocol/sdk` 1.32.2 改用 v2 套件（2.4.0），以支援協定 `2026-07-28` 與 tasks。不改也能用（claude.ai 會退回 `2025-11-25`）。

   **已定案（2026-12-03）**：本階段不升級，維持 1.32.2；長等待沿用「約 90 秒加 SSE keepalive，之後回 `approval_required`」。

---

## 12. 審查紀錄

### 12.1 第四版的兩份審查（2026-12-02）與處理

double check：程式的部分逐項核對；外部文件的部分以官方頁面確認（第 10 節）。

| 來源 | 問題 | 處理 |
|---|---|---|
| 授權 H-1 | 只有權杖也能花用既有會話；嚴格模式失敗後上限仍在 | 決定 5；第 2.1、2.2 節第 1、6 點；第 6.2、6.3 節；AC-2、AC-3 |
| 授權 H-2、接縫 中-3 | `exact` 的收款方與常用清單沒有獨立的錨點 | 決定 6；第 2.2 節第 3 點；第 3.3 節；第 7 節第 4 點 |
| 授權 M-1 | 供應商可單方取走整張上限；孤兒憑證 | 第 2.2 節第 4 點；第 3.1 節（鎖定前先確認前一張已取消） |
| 授權 M-2、接縫 低-6 | 時間鏈錯誤；prepare 期限靠排程 | 第 3.4 節（TTL 1200 秒、倒數）；第 3.2 節第 4 步 |
| 授權 M-3、接縫 中-6 | 簽發端點也能被耗盡；共用 IP 桶 | 決定 8；第 5 節；G1 |
| 授權 M-4、接縫 中-5 | 證據期限、取得方式、隨會話刪除 | 第 6.5 節；第 6.4 節（證據不隨會話刪除） |
| 授權 M-5 | 營運方持有會話金鑰，Voucher 可以補簽 | 第 6.5 節（銷毀、Receipt 為主要證據） |
| 授權 M-6 | 爭議保證金要錢包裡的 USDC | 第 2.2 節第 7 點；第 6.5 節（爭議頁預檢） |
| 授權 M-7 | 錢包揭露太窄 | 第 2.3 節；決定 7（passkey） |
| 授權 M-8 | 權杖的讀取範圍 | 第 2.2 節第 6 點；第 6.3 節 |
| 授權 L-1～L-7 | 冪等的範圍、信任錨點、結果未知、會話覆蓋、Exit 訊號、Gateway 被入侵、疲勞轟炸 | 第 3.2 節第 3～5 步；第 3.1 節（UNKNOWN）；第 6.4 節；第 2.2 節第 8、9 點；第 6.2 節的擁有者總量上限 |
| 接縫 高-1 | SDK 的改法與流程不符 | 第 6.4 節：`adoptSession`、`buildExact`、`submitExact`；以既有設定關閉三條自動路徑 |
| 接縫 高-2 | 會話持久化、序號並行、當機恢復、狀態機 | 第 3.1 節（狀態機）；第 6.4 節（以 `macaroonId` 為鍵、資料庫鎖、進行中紀錄） |
| 接縫 高-3 | 網域、cookie、拓撲 | 決定 4；第 6.1 節（子網域、Bearer、可連性） |
| 接縫 高-4 | SSRF | 第 6.1 節；A0、A1d；AC-10 |
| 接縫 中-1 | Claude 何時回來取結果 | 第 3.2 節第 1、7 步（等待 90 秒、核准頁連結、結果保存 1 小時）；第 6.3 節（MCP tasks） |
| 接縫 中-2 | OAuth 細節 | 第 6.2 節（依官方文件） |
| 接縫 中-4 | 價格改變 | 第 3.2 節第 2、6 步；AC-5 |
| 接縫 中-7 | 停用會話的訊號 | 第 6.4 節 |
| 接縫 中-8 | 請求原文一定要暫存 | 第 6.6 節；第 11 節第 3 點 |
| 接縫 中-9 | 工具層不能直接沿用 | 第 6.3 節 |
| 接縫 中-10 | Web Push、PWA、手機錢包的工作量 | 第 6.7 節；第 7 節第 8 點；A0 第 2 項 |
| 接縫 低-1～9 | 開關已存在、向量範圍、證據雜湊、邊界檢查、路由、倒數、鎖定逾時、重用憑證、簽發失敗的顯示 | 第 6.4、7、6.5、6.1、3.1、3.2 節 |

### 12.2 先前各輪

- 第三版的審查中，適用於本文件的項目已在第四版處理；委託相關的項目移到 AGENT_MANDATE_PLAN。
- 第一版（自架 MCP server）被取代，理由如下：
  - stdio MCP 的啟動命令可以被 Claude 修改；
  - `docker exec` 是任意執行的入口；
  - 同一個帳戶的隔離都不成立；
  - Elicitation hook 可以偽造確認；
  - 遠端 connector 連不到 localhost。

  自架模式仍保留在 `Backend/examples/agent-mcp`，README 要寫明真正隔離的條件。
