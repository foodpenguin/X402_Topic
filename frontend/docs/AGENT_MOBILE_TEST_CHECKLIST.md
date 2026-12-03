# 代理付款手機實測清單（A0 第 2 項、A3、AC-7）

2026-12-03 部署：主控台 `https://x402.foodpenguin.space`、代理服務 `https://agent.foodpenguin.space`（X402-Agent）、示範供應商 `https://provider.foodpenguin.space`（0x0376…，每次 0.001 USDC，同時收 `settle402-batch` 與 `exact`）。

規格來源：`AGENT_APPROVAL_PLAN_2026-12.md` §3、§9；畫面文字取自 `js/components/agent/`、`js/components/approvals/`。每一項記下：裝置／系統版本、錢包、結果（通過／失敗）、失敗時的畫面文字或截圖、時間（方便對照服務記錄）。

## 0. 準備

- [ ] 0.1 連接 Claude（任選一個，A3 最後三種都要測）：
  - claude.ai／Claude 桌面版／手機版：設定 →「連接器（Connectors）」→ 新增自訂連接器 → `https://agent.foodpenguin.space/mcp`
  - Claude Code：`claude mcp add --transport http settle402 https://agent.foodpenguin.space/mcp`，再在 Claude Code 裡完成授權
  - 舊的原型連接器（只有 `wallet_status` 一個工具、描述寫「Placeholder」）先移除，避免混淆
- [ ] 0.2 授權頁（`/agent/authorize`）：用**要當擁有者的錢包**登入 → 確認「轉址主機」是 `claude.ai` 或 `localhost`／`127.0.0.1` → 同意 → 自動回到 Claude。連接器的工具清單應有 10 個（`wallet_status`、`list_providers`、`quote_call`、`list_sessions`、`get_receipts`、`spending_history`、`paid_call`、`pay_x402`、`approval_status`、`resume_payment`）
- [ ] 0.3 擁有者錢包的餘額：
  - `paid_call`（settle402-batch）用 **Vault 可動用餘額**：Email 錢包 0x6334… 目前 47.83 USDC
  - `pay_x402`（exact）用 **錢包裡的 USDC**：Email 錢包目前 7 USDC
  - 外部錢包（MetaMask 等）要另外確認兩種餘額
- [ ] 0.4（選做）在 `/agent` 的「本機常用清單」加入供應商 0x03763bb61c8601A90b96FAB960125E7A5fBC40a2，以及 exact 的「主機 → 收款地址」`provider.foodpenguin.space → 0x03763bb6…`。**不加也可以**，那就順便驗證「不在清單內」的強警示與勾選確認

## 1. PWA 安裝（每台手機各做一次）

- [ ] 1.1 iOS（16.4 以上）：Safari 開 `https://x402.foodpenguin.space` → 分享 →「加入主畫面」→ 新增；圖示與名稱是 Settle402
- [ ] 1.2 Android：Chrome 開同一網址 → 選單「安裝應用程式」（或「加到主畫面」）
- [ ] 1.3 從主畫面圖示開啟：沒有瀏覽器網址列（獨立視窗）
- [ ] 1.4 在 PWA 裡登入（主畫面 App 與瀏覽器的登入是分開的）

## 2. 登入代理服務與推播

- [ ] 2.1 PWA 內到 `/agent` →「用錢包登入」（SIWE：錢包顯示登入訊息，不花 gas、不送交易）→ 顯示已登入
- [ ] 2.2 推播卡 →「開啟通知」→ 系統詢問權限 → 允許 → 卡片顯示「已開啟」
- [ ] 2.3 注意：代理服務的登入權杖只存在分頁記憶體，**重新整理或關閉後要重新登入**；但推播訂閱應保留（關掉 App 後仍收得到通知，見 3.2）
- [ ] 2.4（負面）在 iOS 的 Safari 分頁（不是主畫面 App）打開推播卡：應提示「請先加入主畫面」

## 3. Email 錢包 + passkey（AC-7 後半、A0 2-3）

以 Email 錢包（0x6334…）當擁有者。

- [ ] 3.1 請 Claude：「用 paid_call 呼叫供應商 0x03763bb61c8601A90b96FAB960125E7A5fBC40a2，路徑 /v1/images/generate，方法 POST，body `{"prompt":"phone test 1"}`」
  - 預期：Claude 在 90 秒內等待（工具還沒回）；逾時就回 `approval_required` 和核准頁連結
- [ ] 3.2 **把 PWA 關掉（滑掉）再發請求**：手機收到通知，內容只說有新的待簽付款（不含金額、供應商）
- [ ] 3.3 點通知 → 開啟 PWA 的 `/approvals?id=…`（不是開瀏覽器）
- [ ] 3.4 處理這個請求：按「在這個瀏覽器上處理」→ 顯示供應商核對（讀自鏈上，端點 `https://provider.foodpenguin.space`）、單次價格 0.001、圈存上限、嚴格模式；不在本機清單時出現強警示，要勾「我看過供應商的警示，仍要核准」
- [ ] 3.5 **passkey 登記**：Email 錢包會出現「Email 錢包要先註冊二次確認才能核准」→「註冊二次確認」→ Privy 視窗 → 系統的 passkey（Face ID／指紋）→ 卡片變成「已註冊二次確認」
- [ ] 3.6 「核准並簽名（2 次）」→ 第 1 次 LockAuthorization：**Privy 跳出 passkey 驗證** → 通過後簽名；第 2 次 SessionKey（15 分鐘內同一台裝置不再要求 passkey）
- [ ] 3.7 完成後顯示「已交付，等待供應商回應…」→「已完成」；Claude 那邊得到結果（或用 `approval_status`／`resume_payment` 取回），內容是一段 SVG
- [ ] 3.8 勾了「核准後自動登出 Privy」時：最後一個簽名完成後 Privy 被登出
- [ ] 3.9（負面）再發一筆請求，在 passkey 驗證時按取消：簽名失敗、顯示「你取消了簽名」，沒有扣款；可以「再簽一次」
- [ ] 3.10 記錄：從收到通知到完成兩次簽名的時間（倒數內完成才算通過）

## 4. 外部錢包 + WalletConnect（AC-7 前半、A0 2-2）

以 MetaMask（或其他手機錢包）當擁有者；這個地址要有 Vault 餘額。

- [ ] 4.1 PWA 內登出 → 選錢包登入 → 選 MetaMask → 是否出現 WalletConnect（QR 或「開啟 MetaMask」）→ 跳到 MetaMask App 連線 → 回到 PWA 顯示已連線
  - **這一步最可能失敗**：前端沒有設定 WalletConnect project ID。失敗時記下畫面文字
  - 替代方案（記錄但不算通過 PWA 推播流程）：在 MetaMask App 內建瀏覽器開網站
- [ ] 4.2 `/agent` 用錢包重新 SIWE 登入（帳戶換了要重新登入）並開啟推播（訂閱綁擁有者地址）
- [ ] 4.3 在 Claude 那邊，**用這個外部錢包重新授權連接器**（OAuth 的擁有者以授權時登入的錢包為準），再發 `paid_call`
- [ ] 4.4 收到通知 → 點開 → 處理 → 核准並簽名：手機錢包跳出兩次簽名（LockAuthorization、SessionKey），錢包顯示原始整數與十六進位地址 → 逐項對照
- [ ] 4.5 在倒數內完成兩次簽名、結果回到 Claude；記錄所需時間

## 5. exact 付款（`pay_x402`）

- [ ] 5.1 請 Claude：「用 pay_x402 付款給 https://provider.foodpenguin.space/v1/images/generate，方法 POST，body `{"prompt":"exact test"}`」
- [ ] 5.2 核准頁顯示：付款方式 exact、付款金額 0.001、收款地址（代理服務轉述）、「exact 沒有爭議與 Exit 的保障」；不在本機收款表時要勾「我自己確認過這個收款地址是對的」
- [ ] 5.3 簽一次 TransferWithAuthorization（Email 錢包要 passkey）→ 完成，有交易雜湊
- [ ] 5.4 核對：擁有者**錢包**的 USDC 少 0.001、Vault 餘額不變；收款方是 0x0376…

## 6. 順便可以驗的項目（電腦或第二台手機）

- [ ] 6.1 AC-4：同一個待簽請求在兩台裝置打開，只有先按「處理」的那台能簽；另一台顯示被鎖定
- [ ] 6.2 拒絕：「拒絕這個請求」→ Claude 收到「已拒絕」，不會再用這個請求付款
- [ ] 6.3 逾時：發一筆請求不處理，15 分鐘後狀態變成已過期
- [ ] 6.4 AC-2 撤銷：`/agent` 的已連線客戶端 → 撤銷 → Claude 再呼叫工具應被要求重新授權
- [ ] 6.5 嚴格模式（AC-3）：同一個供應商再呼叫一次，仍要重新核准（嚴格憑證只用一次）

## 7. 回報

失敗或怪異的行為，把項目編號、時間、裝置、截圖給我；我會對照 `D:\x402-svc\logs\X402-Agent.*.log` 與 Gateway 記錄。
