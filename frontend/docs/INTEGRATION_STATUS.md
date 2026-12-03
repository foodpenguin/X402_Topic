# 前端既有介面串接狀態（TASK-FE-A1～A7）

> 日期：2026-10-03
> 範圍：只改 `frontend/`。沒有新增功能頁面，沒有改設計系統。
> 契約來源：`Backend/docs/API_v3_Frontend_Contract.md`（撰寫時為 150 行版本）。
> 相關文件：[INTEGRATION_PLAN.md](./INTEGRATION_PLAN.md)、根目錄 `TODO.md` 第 8 節。

## 0. 結論

- 程式已完成：A1～A7 的前端部分都已實作，`npm run build` 與 78 個純函式測試通過。
- **真實後端驗收（2026-10-04 補充，見 §7）**：資料面與不需登入的畫面已對真實 Gateway＋Indexer＋anvil 驗證；
  需要錢包登入的部分（A2 全部、A4／A6 的卡片畫面）**仍未驗收**，TODO 中對應項目保持未勾選。
- 以下 §0～§6 是 2026-10-03 交付時的紀錄（當時尚無真實後端），保留原文。當時的結論：沒有任何一項用真實後端驗證過。
- 已做的驗證分三種，證據力不同，請勿混用：
  1. 純函式單元測試（node 直接執行）。
  2. **stub 驗證**：以暫存目錄裡的假 Gateway 人工確認畫面狀態邏輯。stub 不是 Gateway，不代表串接成功。
  3. Privy 煙霧測試：以 `.env` 既有的 App ID 在 `http://localhost:3000` 確認 Privy 初始化與登入視窗可開啟、可取消。沒有實際登入。
- 開始真實驗收前必須先改本機 `frontend/.env`（見 §5 第 1 點），否則所有請求都會 404。

## 1. 檔案清單

### 新增

| 檔案 | 內容 |
|------|------|
| `libs/config.ts` | 讀取並驗證 `NEXT_PUBLIC_*`；缺值或格式錯誤回傳 issues，不拋例外 |
| `libs/chains.ts` | chainId → viem chain 與顯示名稱（84532、8453、31337）；CAIP-2 解析 |
| `libs/environment.ts` | 設定＋`/meta` → 環境狀態（config-error／loading／unavailable／chain-mismatch／invalid-meta／ready） |
| `libs/api/client.ts` | `apiGet`：10 秒逾時、AbortSignal、錯誤轉換；本層不重試 |
| `libs/api/errors.ts` | `ApiError { kind, status, code, message, requestId, retryAfterSec }`、中文訊息、`Retry-After` 解析 |
| `libs/api/types.ts` | 回應型別；金額為字串，`null` 代表未知 |
| `libs/api/validate.ts` | 回應的執行期檢查；金額不是十進位字串即視為無效回應 |
| `libs/api/endpoints.ts` | 六個 GET 端點的呼叫函式 |
| `libs/format.ts` | USDC（BigInt、6 位小數）、地址、hostname、時間、區塊格式化 |
| `libs/query-keys.ts` | React Query 鍵：含 chainId、Vault 地址、帳戶地址 |
| `libs/query-policy.ts` | 輪詢間隔、有限重試、429 退避 |
| `libs/data-view.ts` | 查詢狀態 → idle／loading／ready（可標示過期）／error |
| `libs/wallet-select.ts` | 目前使用哪個錢包的選擇規則、拒絕判斷、EOA 判斷 |
| `libs/hooks/useActiveWallet.ts` | 錢包狀態 context 與 Privy 橋接 |
| `libs/hooks/useEnvironment.ts` | `useMetaQuery`、`useEnvironment` |
| `libs/hooks/useGatewayQueries.ts` | `useUserBalance`、`useUserMacaroonCount`、`useProviders`、`useProviderProfile`、`useProviderBalance` |
| `libs/__tests__/*.test.mjs`、`register.mjs`、`ts-resolve-hooks.mjs` | 純函式測試與模組解析 hook |
| `js/components/AppProviders.tsx` | React Query＋Privy＋錢包 context |
| `js/components/WalletControl.tsx` | 導覽列錢包按鈕與選單 |
| `js/components/login/LoginActions.tsx` | 登入頁兩個按鈕 |
| `js/components/dashboard/UserStatCards.tsx` | 使用者 dashboard 卡片 |
| `js/components/providers/ProviderGrid.tsx` | Provider 清單 |
| `js/components/provider-dashboard/ProviderStatCards.tsx` | Provider dashboard 卡片 |
| `js/components/status/{Notice,EnvironmentNotice,WalletNotice,SyncStatus,CardStatus}.tsx` | 最小狀態提示 |
| `lang/app.ts` | 串接用文案 |
| `docs/INTEGRATION_STATUS.md` | 本文件 |

### 修改

| 檔案 | 變更 |
|------|------|
| `package.json`、`package-lock.json` | 新增 `@tanstack/react-query`、`viem`（直接依賴）；新增 `test` script。npm 同時把 dependencies 依字母重排，並把 viem 由 2.49.3 升到 2.57.2 |
| `index_html/layout.tsx` | 以 `AppProviders` 包住 children |
| `js/components/Navbar.tsx` | 兩處「連接錢包」按鈕改用 `WalletControl` |
| `index_html/login/page.tsx` | 兩個按鈕改用 `LoginActions` |
| `index_html/dashboard/page.tsx` | 卡片改用 `UserStatCards` |
| `index_html/providers/page.tsx` | 卡片改用 `ProviderGrid` |
| `index_html/provider-dashboard/page.tsx` | 卡片改用 `ProviderStatCards` |
| `lang/pages.ts` | dashboard 與 providerDashboard 的說明文字（移除訂單、API Key、API 使用狀態） |
| `.env.example`、`config/env.example` | API 位址補 `/v1`，新增 `NEXT_PUBLIC_CHAIN_ID` |

### 刪除

- `js/data/providers.ts`（mock 供應商資料，已無任何引用）。

未修改 `frontend/.env`（使用者本機檔案，含 Privy App ID）。

## 2. 各任務狀態

### A1 環境與鏈設定

已實作：
- 環境變數：`NEXT_PUBLIC_API_BASE_URL`、`NEXT_PUBLIC_CHAIN_ID`、`NEXT_PUBLIC_PRIVY_APP_ID`。合約地址不放環境變數，一律取自 `/meta`。
- 預期鏈未設定時為 84532；程式沒有其他寫死 84532 的地方。本機 anvil 設 `NEXT_PUBLIC_CHAIN_ID=31337`。
- 啟動時比對 `meta.chainId` 與預期鏈、`caip2` 與 `chainId`、`usdcDecimals` 是否為 6。任一不符即暫停業務資料查詢並顯示原因與重試按鈕。
- 設定錯誤（API 位址不合法、chainId 不合法）顯示設定錯誤，不送出任何請求。
- 未設定 Privy App ID 時只停用登入，公開資料仍可瀏覽。

stub 驗證通過：鏈不一致（只打 `/meta`，沒有打業務端點）、meta 500、meta 連不上、USDC 小數位 18、修正後按重試恢復。

待真實後端驗證：正確設定下讀到真實 `/meta`；合約重新部署（Vault 地址改變）後畫面改用新部署的資料。

### A2 登入與帳戶、網路切換

已實作：
- `AppProviders` 掛載 `PrivyProvider`：`loginMethods: ['wallet','email']`、`embeddedWallets.createOnLogin: 'users-without-wallets'`、`externalWallets.coinbaseWallet.connectionOptions: 'eoaOnly'`、`defaultChain`／`supportedChains` 只放預期鏈。
- `useActiveWallet()` 回傳 `status`（unavailable／loading／disconnected／no-wallet／connected）、`address`、`chainId`、`isCorrectChain`、`accountKind`、`login`、`switchChain`、`disconnect` 等。
- 導覽列：未連線「連接錢包」；登入視窗開啟時停用並顯示「連線中…」；連線後顯示縮寫地址與網路，選單含複製地址、切換網路、選擇錢包（多於一個時）、中斷連線。
- 登入頁：兩個按鈕分別開啟只含錢包、只含 Email 的 Privy 視窗；連線後導向 `/dashboard`。
- 取消登入：留在原頁，不顯示錯誤。拒絕切鏈：顯示「已取消切換網路」，不拋未處理的錯誤。
- 切換帳戶或登出：取消並移除其他帳戶的查詢。

Privy 煙霧測試通過（`http://localhost:3000`，既有 App ID）：Privy 可初始化；兩種登入視窗都能開啟且內容正確；連按兩次只開一個視窗；關閉視窗後按鈕恢復、沒有錯誤訊息。

**完全未驗證**（需要真人操作錢包或信箱）：Wallet 實際登入、Email 實際登入與嵌入式錢包建立、在 MetaMask 切換帳戶、錯鏈與切鏈、拒絕切鏈、登出重登、合約錢包提示、31337 是否被 Privy 嵌入式錢包接受、`localhost:3000` 以外的來源是否在 Privy 允許清單內。

### A3 API client、型別、金額與 React Query

已實作並有單元測試：
- 錯誤型別、10 秒逾時、AbortSignal、429 `Retry-After`。
- 重試上限 2 次（網路錯誤與 5xx 指數退避；429 依 `Retry-After`，超過 30 秒不在同一次查詢內等待）。4xx、格式錯誤、取消、逾時不重試。
- 金額只接受十進位字串，以 BigInt 處理；`null` 回傳未知，不顯示為 0；負值不截成 0。
- 鍵含 chainId、Vault 地址、帳戶地址；沒有使用 `placeholderData`／`keepPreviousData`。
- 輪詢：balance 15 秒、憑證總數 15 秒、meta 60 秒、providers 60 秒、provider profile 60 秒。分頁隱藏時暫停輪詢與重試。

請求預算（限流 30 次／60 秒）：單一端點正常 4 次／分；持續失敗時最多 12 次／分。

stub 驗證通過：500 時共 3 次請求後顯示錯誤；429 後下一次請求正好在 `Retry-After` 8 秒後；卡住的請求 10 秒後顯示逾時且連線被中止；金額為浮點數時顯示格式錯誤而不是數字。

待真實後端驗證：真實的 404、429、500、CORS 標頭是否可讀。

### A4 使用者 dashboard

已實作：
- 可用餘額＝`availableBalance`；小字「圈存中 X ／ 鏈上 Y」；`onChainBalance` 為 null 顯示「鏈上餘額暫時無法取得」。
- 憑證總數＝`/macaroons?page=1&pageSize=1` 的 `pagination.totalItems`。
- 進行中憑證＝`activeMacaroons`。
- 未登入顯示「—」與連接提示；載入中顯示骨架；失敗顯示訊息、重試、Request ID；全為 0 時顯示 0 並附「此地址目前在 Gateway 帳本中沒有餘額與憑證」（不推論是否入過金）。
- `deficit: true` 時顯示警告。

stub 驗證通過：以上各狀態；兩帳戶切換時舊帳戶的延遲回應被中止，新帳戶畫面只出現載入中與自己的數字。

待真實後端驗證：TODO A4 的全部驗收（入金 1 USDC、簽發、回報、到期後的數值；Indexer 未套用前不提前增加）。

### A5 Provider 清單

已實作：
- 名稱＝endpoint 的主機名稱＋縮寫地址；URL 不合法或不是 http(s) 時以縮寫地址為標題並註明「端點格式無效」。
- 不顯示 Provider 標籤（2026-10-27 決定：後端沒有任何寫入 `tags` 的來源，`validate.ts` 仍解析但沒有元件顯示）；價格欄改「質押」；鏈名稱取自 `supportedChains[0]`。
- 移除「審核中」；`isActive=false` 顯示「未接受新憑證」。
- 只顯示第一頁 24 筆，超過時顯示「依質押額顯示前 24 筆，共 N 筆」。
- 空清單、失敗、載入中分開呈現；失敗不會退回任何範例資料。

stub 驗證通過：空清單、30 筆、500 後重試恢復、壞 URL 與 `javascript:` URL 不崩潰。

待真實後端驗證：鏈上註冊、罰沒、停用後在一個輪詢週期內反映。

### A6 Provider dashboard

已實作：
- 先查 `GET /providers/{addr}`：HTTP 404 且 `code=40402` 才顯示「此地址尚未註冊為供應商」，卡片顯示「—」，並且不查 balance。其他失敗顯示錯誤與重試。
- 累計收益（含待上鏈）＝`totalEarned`，小字顯示 `pendingBalance`。
- 鏈上可提領＝`withdrawableBalance`，小字顯示鏈上餘額與爭議保留額。後端沒有回傳該欄位時，標籤自動改為「鏈上餘額」並顯示 `onChainBalance`。
- 進行中憑證＝`activeMacaroons`。
- `cooldownEnd` 非 null 時顯示「解質押冷卻中，至 {時間}」。
- 沒有使用 `isFrozen`；以 `disputeReserved` 的實際金額呈現。

stub 驗證通過：未註冊、無 code 的 404（顯示錯誤而非未註冊）、冷卻中、`onChainBalance` 為 null、沒有 `withdrawableBalance`、有爭議保留額。

待真實後端驗證：TODO A6 的全部驗收；BE-17 完成後重驗收益與保留額。

### A7 同步、失敗與重試狀態

已實作（三個業務頁面的卡片下方）：
- 資料所屬鏈、chainId、Vault 縮寫地址。
- `synced`「已同步」；`lagging`「同步中，落後 N 個區塊；數值可能過期」；`degraded`「資料不完整」＋缺口數、最低區塊、原因；`unknown`「同步狀態未知」。未知的 status 字串一律當成 unknown。
- 已套用區塊（`appliedBlock`）、safe 區塊、Indexer 回報時間、畫面取得時間分開顯示。
- meta 更新失敗但仍有舊資料：顯示警告、把狀態改為「最後已知狀態：…」並提供重試。
- 各卡片的舊資料在更新失敗時標示「更新失敗，顯示的是 {時間} 的資料，可能已過期」。

stub 驗證通過：四種 status、Gateway 停止後的過期標示、重啟後重試恢復。

待真實後端驗證：暫停 Indexer、注入缺口、RPC 出錯、重組、恢復追上。

本階段沒有交易 UI，「請求送出／交易已確認」兩段狀態沒有對應畫面；目前只區分「後端已套用」（appliedBlock）與「畫面已更新」（畫面取得時間）。

## 3. 實際執行的命令與結果

在 `frontend/` 執行，Node v22.12.0、npm 10.9.2。

| 命令 | 結果 |
|------|------|
| `npm run build`（修改前） | 通過 |
| `npm install --save @tanstack/react-query viem` | added 2、changed 8；`@tanstack/react-query` 5.104.1、`viem` 2.57.2；`@privy-io/react-auth` 維持 1.99.1。npm 回報 52 個既有弱點，未處理 |
| `npx tsc --noEmit --incremental false -p .` | exit 0 |
| `npm test` | 78 通過、0 失敗 |
| `npm run build`（修改後） | 通過，14 個靜態頁面；`/dashboard` 173 kB、`/providers` 172 kB、`/provider-dashboard` 173 kB |

`npm test` 等同 `node --experimental-strip-types --import ./libs/__tests__/register.mjs --test "libs/__tests__/*.test.mjs"`，需要 Node 22.6 以上。沒有引入測試框架。

stub 驗證的做法：
- 假 Gateway 放在工作階段暫存目錄，未放進 repo。
- `next dev -p 3100`，以行程環境變數指向 stub、`NEXT_PUBLIC_CHAIN_ID=31337`、Privy App ID 設為空。
- 需要帳戶的畫面：臨時建立 `app/stub-preview/page.tsx`，以假的錢包狀態覆寫 context；驗證後已刪除，最終建置不含該頁。
- 因此 stub 驗證沒有經過 `usePrivyActiveWalletState`；切換帳戶時「主動取消並移除舊查詢」那段只有鍵的判斷函式有單元測試，實際效果待真實登入驗證。
- 瀏覽器面板當時是隱藏的（`visibilityState=hidden`），重試與輪詢因此暫停；驗證時以 JS 覆寫 `visibilityState` 模擬分頁可見。

## 4. 假設與依據

1. **Privy 用法**（依安裝的 1.99.1 `dist/dts` 與 `dist/esm` 核對）：
   - `useWallets().wallets` 是所有已連線錢包，依 `connectedAt` 由新到舊排序，再把已棄用的 `setActiveWallet` 指定者移到最前。`wallets[0]` 是最近連線者，不是使用者選用者。
   - 每個 connector 只回報錢包目前選用的一個帳戶；在 MetaMask 切帳戶會換成新帳戶。
   - Privy 匯出的 `useActiveWallet` 沒有文件，綁定其 wallets-pill 元件，未採用。
   - 選擇順序：使用者在選單選的錢包來源 → `user.wallet`（已連線且已連結）→ 其他已連結錢包 → 最近連線者。寫在 `libs/wallet-select.ts`。
   - 2026-12-03 起先以 `ownedWallets` 過濾：有任何已連結到登入者的錢包在線時，只列出、只採用已連結的錢包；瀏覽器自動重連但沒有連結到這個帳戶的外部錢包（例如之前用 WalletConnect 連過的 MetaMask）不列在選單。沒有任何已連結的錢包在線時（Wallet 登入後在錢包內切換帳戶）才採用未連結的錢包。
2. 使用者在 MetaMask 切到未連結 Privy 帳號的地址時，畫面會跟著換到該地址。理由：Gateway 不使用 Privy 登入狀態，登入只代表取得地址。
3. `NEXT_PUBLIC_API_BASE_URL` 未設定：開發模式用 `http://localhost:3001/v1` 並顯示提示；正式建置顯示設定錯誤。理由：避免部署後的網站呼叫訪客的 localhost。
4. 「未註冊」嚴格要求 `code=40402`。理由：API 位址設錯也會得到 404。
5. 逾時不在同一次查詢內重試。理由：否則畫面會停在載入中超過 30 秒。
6. 鏈不一致的提示只出現在三個業務頁面，沒有做全站橫幅。理由：首頁與文件頁不顯示業務資料，也不呼叫 API。
7. 前端只內建 84532、8453、31337 的鏈參數。預期鏈是其他值時仍可讀資料，但無法代為切鏈。
8. EOA 檢查透過錢包自己的 RPC 呼叫 `eth_getCode`，只在正確的鏈上執行；EIP-7702 委派視為 EOA；嵌入式錢包不檢查。
9. `lang/pages.ts` 的 dashboard 說明一併改字（INTEGRATION_PLAN §5.3 原列為不在範圍）。理由：原文提到的訂單與 API 使用狀態在畫面上已不存在。
10. Provider dashboard 多一行「已註冊供應商 · 質押 X USDC · 主機名稱」，卡片多一行單位「USDC」。理由：區分「已註冊零收益」與「未註冊」，以及原本的 `$` 不是正確單位。

## 5. 需要後端或主 agent 配合

1. **本機 `frontend/.env` 需修改**（我沒有動它）：`NEXT_PUBLIC_API_BASE_URL` 目前是 `http://localhost:3001`，少了 `/v1`；沒有 `NEXT_PUBLIC_CHAIN_ID`，anvil 驗收需設 `31337`。不改的話畫面會顯示警告，且所有請求 404。
2. CORS：`CORS_ORIGINS` 需包含前端來源（例如 `http://localhost:3000`），並暴露 `X-Request-Id`、`Retry-After`。前端只送 `Accept` 標頭，不會觸發 preflight。沒暴露 `Retry-After` 時前端以 5 秒為預設等待。
3. `GET /providers/{addr}` 未註冊時必須是 404 且 body 含 `code: 40402`。
4. 所有金額必須是十進位字串。回傳 number 會被前端判為無效回應。
5. `/meta`：`caip2` 必須等於 `eip155:{chainId}`、`usdcDecimals` 必須是 6、`deployment.contracts.vault` 必須是合法地址，否則前端暫停業務資料。
6. `indexer.status` 出現四個值以外的字串時，前端顯示為「同步狀態未知」。
7. Privy 後台：若驗收不是用 `http://localhost:3000`，需把該來源加入允許清單。

契約目前沒有發現缺漏的欄位。

## 6. 既有問題（未處理，不在本階段範圍）

- `btn-primary`、`btn-outline`、`btn-ghost`、`glass-card`、`glow-card`、`stat-glow-card`、`stat-number`、`text-prism-purple`、`glass-nav`、`pulse-dot` 等 class 在 `css/globals.css` 與 Tailwind 設定中都沒有定義。既有頁面的按鈕與卡片因此沒有對應樣式。本次沿用原 className，沒有補樣式。
- 首頁有一個既有的 SVG path console 錯誤（`<path> attribute d: Expected number`）。
- `docs/STRUCTURE.md` 未隨本次新增的目錄更新。
- 首頁與 Footer 的行銷文案與協議不符的部分（INTEGRATION_PLAN §5.3）未動。

## 7. 以真實後端驗收（2026-10-04）

環境：`Backend/test/integration/dev-stack.js`（anvil＋v3 合約＋Gateway API＋Indexer＋workers＋PostgreSQL＋Redis；
以真實交易產生兩個供應商、入金、三張憑證）。Gateway 於 `http://localhost:3001/v1`，chainId 31337。

啟動方式：

```bash
cd Backend && npm run test:env:up && node test/integration/dev-stack.js
# 另一個終端機
cd frontend && NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/v1 NEXT_PUBLIC_CHAIN_ID=31337 npm run dev
```

### 7.1 自動化：前端 API 層對真實 Gateway（`npm run test:gateway`，11／11 通過）

`libs/__tests__/gateway.integration.mjs` 使用前端實際的 client、回應驗證器與環境判定函式，資料全部來自真實鏈上狀態與帳本：

| 任務 | 驗證內容 |
|------|---------|
| A1 | `/meta` 的鏈、合約地址；預期鏈與 Gateway 不同時判定為 `chain-mismatch` |
| A3 | API 位址少了 `/v1` 的 404 不被當成「未註冊」；真實的 429 帶 `Retry-After`，其他地址不受影響 |
| A4 | 餘額等於 PostgreSQL 帳本，且鏈上餘額＝可用＋圈存＋已消費未上鏈＋待出金；入金在 Indexer 套用後才增加；簽發、回報後各欄位變化正確；從未出現的地址是合法的 0 |
| A5 | 清單來自鏈上註冊、依質押排序；解質押後自清單移除 |
| A6 | 未註冊為 404＋40402；收益上鏈前不計入可提領；上鏈後 `withdrawableBalance` 等於鏈上餘額；冷卻期限 |
| A7 | Indexer 停止 → `lagging`；事件缺口 → `degraded`、`appliedBlock` 停在缺口前、修復後入金只入帳一次；RPC 中斷 → `onChainBalance = null`、狀態不為 `synced` |

餘額端點讀取由 Outbox 非同步更新的投影：寫入後約一秒內才反映，測試以輪詢等待。

### 7.2 瀏覽器實看（`next dev`，未登入）

| 頁面 | 狀態 | 看到的畫面 |
|------|------|-----------|
| `/providers` | 正常 | 真實註冊的供應商（hostname、縮寫地址、質押 500 USDC、「本機 Anvil」）；資料來源列出鏈與 Vault；「已同步、已套用區塊、safe 區塊、兩種時間」 |
| `/dashboard` | 事件缺口 | 「資料不完整」「有 1 段事件缺口（最低區塊 #140）」，已套用區塊停在 #139、safe 為 #149；卡片顯示「—」與「請先連接錢包」 |
| `/provider-dashboard` | Indexer 停止 | 「同步中，落後區塊數未知；數值可能過期」 |
| `/providers` | Gateway 停止 | 「無法取得 Gateway 的網路與部署資訊，已暫停顯示業務資料」「無法連線至 Gateway」與重試；沒有殘留的舊資料 |

跨來源讀取經由 Gateway 的 CORS 白名單（`CORS_ORIGINS=http://localhost:3000`）；回應標頭 `X-Request-Id`、`Retry-After` 可讀。

### 7.3 仍未驗收（需要真實錢包登入）

我不能代為登入 Privy 或建立帳號，以下必須由使用者操作驗收：

1. **A2**：Wallet 與 Email 登入、取消登入、兩個帳戶來回切換、錯鏈與拒絕切鏈、登出重登；延遲的舊回應不污染新帳戶。
   anvil 的測試帳戶私鑰可匯入錢包；`curl http://127.0.0.1:3999/state` 會列出有資料的地址。
2. **A4／A6 的卡片畫面**：登入有資料的帳戶後，三張卡片的數字、合法 0、`onChainBalance = null` 的呈現（資料本身已由 7.1 驗證）。
3. **A1**：把 `NEXT_PUBLIC_CHAIN_ID` 設為 84532 連到 anvil 的 Gateway，確認畫面顯示鏈不一致並暫停業務資料（判定邏輯已由 7.1 驗證）。
4. **A7**：重組後的畫面。
5. 公開測試網（Base Sepolia）上的全部項目。

本機 `frontend/.env` 目前的 `NEXT_PUBLIC_API_BASE_URL` 沒有 `/v1`、也沒有 `NEXT_PUBLIC_CHAIN_ID`（使用者的本機檔，未修改）；
上面的驗收是以啟動時的環境變數覆寫。日常開發請依 `.env.example` 補上。

## 8. 跨鏈入金頁（2026-10-04 新增）

範圍：使用者明確要求的新頁面 `/deposit`（不屬於 A1～A7 的「既有介面串接」）。規則見 `Backend/docs/Protocol_Spec_v3.md` §12。
這是本前端第一個會送出交易的頁面：`approve` 與 `depositForBurnWithHook`（來源鏈），以及退路用的 `Solver.settle`（目標鏈）。

### 8.1 新增與修改

| 檔案 | 內容 |
|------|------|
| `app/deposit/page.tsx`、`index_html/deposit/page.tsx` | 路由 |
| `js/components/deposit/CrossChainDeposit.tsx` | 表單（金額、入帳方式、報價）、送出流程、進度、自行送出入帳交易、最近的入金 |
| `libs/crosschain/index.ts`、`proof.ts` | 純函式（金額、hookData、intentId、步驟）、向 Circle 取得證明 |
| `libs/api/crosschain.ts`、`libs/hooks/useCrossChain.ts` | `/crosschain/*` 端點、回應檢查與查詢 hooks |
| `libs/api/client.ts` | 新增 `apiPost`（唯一的 POST：登記來源鏈交易雜湊） |
| `libs/chains.ts`、`js/components/AppProviders.tsx` | 加入來源鏈（Ethereum Sepolia；本機為 31338），並列入 Privy 的 `supportedChains` |
| `libs/hooks/useActiveWallet.ts` | 新增 `getProvider()`、`switchToChain(chainId)` |
| `lang/app.ts`、`lang/pages.ts`、`lang/zh-TW.ts` | 文案、頁面標題、導覽列「入金」 |

樣式：本頁使用 `css/globals.css` 目前有定義的 `porcelain-card` 與 `btn-warm-primary`。
既有頁面（dashboard、provider-dashboard、login、導覽列的錢包按鈕）仍使用樣式表已不再定義的類別（`glow-card`、`glass-card`、`btn-primary` 等），
卡片與按鈕目前沒有底色與邊框；這是樣式表改版後的既有問題，本次未處理。

### 8.2 行為

- 受益人固定為目前連線的地址，寫入燒毀交易的 `hookData`；`mintRecipient` 與 `destinationCaller` 都是 Gateway 回報的 Solver 合約。
- `maxFee` 與 `minFinalityThreshold` 取自 `GET /crosschain/quote`。報價與輸入金額不一致時（輸入剛改變）不送出。
- 送交易的對象不單憑 Gateway 的回應（獨立審查後加入）：
  - 來源鏈的 TokenMessenger、USDC 與 CCTP domain 必須與 `libs/chains.ts` 固定的 Circle 位址一致；目標鏈與 Vault 必須就是 `GET /meta` 的部署。不一致時顯示錯誤並停用送出。
  - 送出前以公開 RPC 在目標鏈上讀取 Solver 合約的 `getVault`／`getUSDC`／`getTokenMessenger`／`localDomain` 加以核對；讀不到就不送出（本機測試鏈略過）。
  - 無法分辨參照都正確、但邏輯被改過的仿冒 Solver 合約；要排除需在前端固定 Solver 位址（規格 §12.8）。
- 送出前確認錢包實際所在的鏈是來源鏈、USDC 餘額足夠；授權額度不足才送 `approve`。
- 燒毀交易一送出就把雜湊寫入 `sessionStorage`；重新整理後憑雜湊向 Gateway 登記並接續進度。之後的任何失敗都不會重送燒毀。
  在錢包加速交易時以實際上鏈的雜湊接續；取消或被另一筆交易取代時回報「沒有完成入金」。
- 進度分四步，各自獨立：來源鏈確認、Vault 鏈上入帳、Gateway 帳本同步、Solver 取回資金（只有墊付的入金才有）。
  「鏈上已入帳」不顯示為「可用」；帳本同步後才顯示「可用於取得憑證」。
- Gateway 無法登記或沒有代送入帳交易時，可按「自行送出入帳交易」：頁面優先直接向 Circle 的證明服務取得最新的訊息與證明（Circle 的 API 允許跨來源讀取；Gateway 保存的那一份可能已過期，只作為備援），切到目標鏈後由使用者的錢包送出 `Solver.settle`。
- `REORGED`（來源鏈交易被重組）不視為終態：交易重新被納入後進度會恢復，頁面持續輪詢。
- 合約錢包不能送出（D12）。使用者在錢包取消時顯示「已取消」，不視為錯誤。

### 8.3 驗證

| 項目 | 結果 |
|------|------|
| `npm run build` | 通過；`/deposit` 為靜態路由 |
| `npm test` | 90／90（新增 12 項：金額解析、hookData、intentId、步驟、回應檢查、端點參數、Circle 證明的取用、Gateway 設定與固定位址的比對） |
| `npm run test:gateway`（`DEV_STACK_CROSSCHAIN=1` 的 dev-stack：兩條 anvil＋模擬的 Circle 合約與證明服務） | 14／14，另 1 項依設計略過（「未啟用」的情況，改由後端 `x02` 測試涵蓋）。跨鏈 3 項：設定與報價；Solver 墊付各階段與帳本；worker 停止時自行完成入帳 |
| intentId 三方一致 | 前端測試的期望值由後端實作算出；後端實作在整合測試中與鏈上 `Solver.computeIntentId` 比對 |
| 目標鏈核對所用的公開 RPC（`https://sepolia.base.org`） | 以相同的 viem 呼叫讀取已部署的 Solver 合約，四個值與固定位址及部署一致；該 RPC 允許瀏覽器跨來源請求 |
| 瀏覽器實看（`next dev`，未登入，對著上述 dev-stack） | 頁面載入 Gateway 的真實設定（來源鏈、同步狀態）；輸入 25.5 顯示墊付實收 25.4235、直接入帳 25.4745；輸入 150 顯示「超過 Solver 單筆上限」並只列直接入帳；未連接錢包時送出鈕停用 |

### 8.4 尚未驗收（需要真實錢包）

我不能代為登入 Privy 或操作錢包，以下由使用者在測試網操作驗收。合約、後端與 API 層已用腳本在 Ethereum Sepolia → Base Sepolia 實跑（`Backend/test/testnet/t02-crosschain.js`），
但那是以程式直接送交易，不經過這個頁面。

1. Wallet 登入後，從 Sepolia 入金小額 USDC：錢包切鏈、`approve`、燒毀、進度依序前進，最後 dashboard 的可用餘額增加。
2. Email 嵌入式錢包（需先轉入 Sepolia ETH）走同一流程。
3. 在錢包取消切鏈、取消 `approve`、取消燒毀時的畫面。
4. 燒毀後重新整理頁面，進度接續。
5. 「Circle 快速轉帳」模式，以及「自行送出入帳交易」（可在 Gateway 的 workers 未啟動時測試）。
   送出前的「在目標鏈核對 Solver 合約」步驟會出現在畫面上；這一步在瀏覽器內的實際行為（含公開 RPC 連不上時的訊息）也尚未實看。
6. 入金後錢包停在 Sepolia：導覽列與提示顯示網路不符，並可切回 Base Sepolia。

前端啟動設定：`NEXT_PUBLIC_API_BASE_URL` 指向 Gateway（含 `/v1`）、`NEXT_PUBLIC_CHAIN_ID=84532`；Privy 後台需允許 Sepolia 與 Base Sepolia。

## 9. 介面改版與新增的資料檢視（2026-10-14）

範圍：使用者要求「乾淨、易操作、像專業金融科技產品」的介面，並以清單、搜尋與資料呈現的版型呈現技術文件中的資料。
資料層（API client、回應檢查、查詢 hooks、錢包、跨鏈入金的交易流程）沿用，只改呈現與新增讀取端點。

### 9.1 變更

| 項目 | 內容 |
|---|---|
| 設計系統 | `tailwind.config.ts`、`css/globals.css` 全面改寫，見 `docs/DESIGN.md` |
| 頁首 | 標誌、主要導覽、網路與同步狀態（`GET /meta`）、錢包按鈕；行動版選單 |
| `/` | 首頁改寫：評估報告的實測數據（標明條件）、運作方式、設計原則、現況與限制。首頁不讀 `/meta`（2026-10-27 更正：原本寫的首頁從 `/meta` 讀取部署資訊並沒有實作；網路與同步狀態改在頁首與主控台頁尾顯示，治理是否有 timelock 顯示在主控台頁尾的資料來源旁） |
| `/dashboard` | Vault 餘額（可用／圈存中／已結算待上鏈／鏈上）＋支付憑證清單（`GET /user/{addr}/macaroons`，可依狀態篩選、分頁、展開詳情）＋鏈上活動時間軸（`GET /user/{addr}/transactions`） |
| `/provider-dashboard` | 收益與可提領＋收到的憑證（`GET /provider/{addr}/macaroons`）；未註冊顯示空狀態 |
| `/providers` | 主從詳情：清單＋搜尋（端點或地址），右側為 `GET /providers/{addr}` 的完整資料 |
| 唯讀檢視 | `?address=0x…` 檢視任一地址的公開資料（D18），供營運者查看 AI 代理的帳戶；不提供需要簽名的操作 |
| `/deposit`、`/login` | 版面調整；入金的交易邏輯未變更 |
| 文件 | `/docs` 概覽、`/docs/whitepaper` 協議說明、`/docs/api` API 參考、`/docs/audit` 安全與審查、`/blog` 更新紀錄：內容改依 `Backend/docs` 撰寫。原頁面列出不存在的端點與不實的第三方審計，已移除 |
| 移除 | 未被路由使用的舊元件與 `/design-showcase`；寫死的行銷數字（6+ 鏈、10 秒、90%、Solana 等） |
| 呈現規則 | `libs/credentials.ts`：憑證狀態、上鏈狀態、使用比例（BigInt）、時間線階段（規格 §3）、鏈上活動對指定地址的意義 |

### 9.2 驗證

| 命令或方式 | 結果 |
|---|---|
| `npx tsc --noEmit` | 通過 |
| `npm test` | 98／98（新增 `credentials.test.mjs` 8 項：狀態對照、0 元不上鏈、使用比例、時間線邊界、活動方向、回應檢查） |
| `npm run build` | 通過，12 個靜態路由 |
| 瀏覽器（桌面 1024px、手機 375px） | 以暫存目錄中的假 Gateway（只回傳 API 格式的固定資料）檢查有資料時的版面：首頁、總覽（含展開詳情與時間軸）、供應商、供應商後台、入金、文件。沒有橫向捲動、主控台沒有錯誤 |

**假 Gateway 的檢查只證明版面與狀態呈現，不是串接驗證。** 新增的三個清單端點尚未對真實 Gateway 驗證：
本機沒有 Docker 與 Foundry，無法啟動 `Backend/test/integration/dev-stack.js`。驗收時請以 dev-stack 或測試網 Gateway 重跑 `npm run test:gateway`，並實看總覽與供應商後台。

### 9.3 尚未處理

- 錢包登入相關的驗收（§7.3、§8.4）仍需真實錢包。
- 交易類功能頁（同鏈入金、出金、Gasless、Zap、供應商註冊、爭議、Exit）尚未提供介面。

## 10. 資金操作頁（2026-10-14 第二輪）

新增出金、Exit、支付爭議、供應商註冊與證據備份、同鏈與 Gasless 入金、Zap、支付憑證與鏈上活動頁，並改為官網／主控台兩種版面。
頁面、依據、安全設計與驗證結果見 [REDESIGN_2026-10.md §7](REDESIGN_2026-10.md)。

| 狀態 | 說明 |
|---|---|
| 已驗證 | 型別檢查、117 項單元測試（含 4 項以後端 eip712.js 交叉核對簽名）、production build；假 Gateway＋真實 Base Sepolia 合約的畫面與鏈上讀取 |
| 未驗證 | 所有需要錢包簽名的流程；對真實 Gateway 的串接。這些頁面在真實環境驗收前，不應標為完成 |
