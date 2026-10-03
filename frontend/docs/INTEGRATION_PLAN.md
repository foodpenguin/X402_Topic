# 前端串接規劃（本階段：既有介面串接）

> **日期**: 2026-10-03
> **性質**: 規劃文件，不含程式碼變更
> **範圍**: 只串接既有頁面與既有操作入口。不改版、不重構設計系統、不新增功能頁面
> **相關文件**: [X402_Interface_Design.md](../../Backend/docs/X402_Interface_Design.md)、
> [Defect_Fix_Plan.md](../../Backend/docs/Defect_Fix_Plan.md)、[Gateway_interface.yaml](../../Backend/docs/Gateway_interface.yaml)

---

## 0. 結論

1. **前端目前沒有任何串接。** 所有業務數字都是寫死的常數；`@privy-io/react-auth` 列在依賴中，
   但程式碼裡從未初始化；全站 0 個 API 呼叫、0 個錢包連線。
2. **既有介面裡沒有任何資金操作入口。** 唯一的操作是「連接錢包」與「Email 登入」兩種按鈕（都沒有綁定事件）。
   入金、出金、Provider 註冊、憑證簽發、爭議、Exit 全部沒有頁面或按鈕。
   因此本階段（A）的實際內容是：**錢包連線 + 四個頁面的靜態資料換成真實資料**。
   所有交易流程依規則列入後續階段（C）。
3. **有 6 個欄位的標籤與目前設計不符**，例如「有效 API Key」（系統是純簽名認證，沒有 API Key）、
   「審核中」（系統是免審核）、「本月 API 呼叫」（Gateway 依設計看不到服務呼叫）。
   這些欄位需要最小幅度改字才能接上真實資料，否則只能顯示假數字。逐項理由見 §2.6。
4. **串接被 4 個後端缺口擋住**（§4，B1~B4）：Gateway 沒有 CORS、預設 port 與 Next.js 衝突、
   沒有可查詢鏈設定與 Indexer 同步進度的端點、沒有部署腳本可以建立真實測試環境。
   其中 B4（部署腳本）是驗收的前提，沒有它就無法證明「資料來自指定環境」。
5. **本階段可以和合約缺陷修正（Defect_Fix_Plan F16~F20）並行。** A 只使用回應格式不受 F16~F20 影響的讀取端點
   （§3.1）。合約重新部署後地址會變，因此地址一律由後端 `/v1/meta` 提供，不寫死在前端。

---

## 1. 既有介面盤點

### 1.1 頁面與入口總表

| 頁面 / 元件 | 位置 | 目前內容 | 資料性質 | 本階段 |
|------------|------|---------|---------|--------|
| 導覽列 | `js/components/Navbar.tsx` | 「登入」連結、「連接錢包」按鈕（桌面與行動版各一） | 按鈕無事件 | **納入**（A2） |
| 登入頁 | `index_html/login/page.tsx` | 「連接 Web3 錢包」「Email 登入」兩個按鈕 | 按鈕無事件 | **納入**（A2） |
| 使用者 dashboard | `index_html/dashboard/page.tsx` | 3 張卡片：錢包餘額、本月 API 呼叫、有效 API Key | 寫死常數 | **納入**（A4） |
| Provider 清單 | `index_html/providers/page.tsx`、`js/data/providers.ts` | 4 張卡片：名稱、類別、價格、鏈、狀態 | `mockProviders` | **納入**（A5） |
| Provider dashboard | `index_html/provider-dashboard/page.tsx` | 3 張卡片：本月收益、註冊服務、活躍用戶 | 寫死常數 | **納入**（A6） |
| 首頁 Hero / 統計 | `HeroSectionWarm.tsx`、`StatsDisplayWarm.tsx` | 「6+ 鏈」「10s」「90%」 | 行銷文案 | 不納入：行銷內容，非業務資料 |
| 首頁數據儀表板 | `DataDashboardWarm.tsx` | 3 個指標，點擊出現紙屑動畫 | 行銷文案 | 不納入：同上 |
| 首頁 PoC 演示 | `MacaroonPoCWarm.tsx` | 選 caveat 積木、「發起意圖」播放動畫 | 純動畫 | 不納入：概念演示，不是產品操作（內容問題見 §5.3） |
| 文件 / 白皮書 / 審計 / API 文件 / 部落格 | `index_html/docs/**`、`index_html/blog` | 靜態文字 | 靜態內容 | 不納入：內容維護，非串接 |
| 設計展示 | `app/design-showcase` | 元件樣式展示 | 內部頁 | 不納入 |
| 未使用的程式碼 | `js/data/home.ts`、`index_html/home/page-new.tsx`、`IntentSlingshot.tsx`、`DataDashboard.tsx` | 沒有被任何路由引用（後兩者只被 design-showcase 引用） | — | 不納入，僅記錄 |

### 1.2 使用者 dashboard 逐欄核對

| 欄位（現值） | 對應的真實資料 | 來源 | 後端可用 | 處置 |
|-------------|--------------|------|---------|------|
| 錢包餘額 1,240.50 USDC | 熱帳本可用餘額 `availableBalance`；另有鏈上已入帳 `onChainBalance`、圈存中 `lockedBalance` | `GET /v1/user/{addr}/balance` | 可用 | 納入。標籤改「可用餘額」，見 §2.6 |
| 本月 API 呼叫 3,842 次 | **協議沒有這個資料。** 純支付定位下 Gateway 不經手服務流量，看不到呼叫次數 | — | 不存在 | 改為「憑證總數」：`GET /v1/user/{addr}/macaroons?pageSize=1` 的 `pagination.totalItems`。「本月」需要時間篩選，後端沒有，不硬做（§4 B5 選配） |
| 有效 API Key 2 組 | **系統沒有 API Key。** 最接近的概念是「進行中的憑證」：持有者可向供應商取得服務 | `GET /v1/user/{addr}/balance` 的 `activeMacaroons` | 可用 | 改為「進行中憑證」 |

### 1.3 Provider 清單逐欄核對

| 欄位（現值） | 對應的真實資料 | 來源 | 後端可用 | 處置 |
|-------------|--------------|------|---------|------|
| 名稱 OpenAI Proxy | **Registry 沒有名稱欄位。** 唯一可識別資料是 `endpointUrl` | `GET /v1/providers` | 可用（僅 URL） | 顯示 endpoint 主機名稱，並附縮寫地址 |
| 類別 LLM | `tags[0]` | 同上 | **欄位存在但永遠是空陣列**：Indexer 建檔時寫死 `tags: []`，沒有任何來源 | 有值才顯示，空則不顯示。正式來源見 B6（選配） |
| 價格 $0.002/req | **協議沒有定價資料。** 定價屬供應商自己的商業邏輯 | — | 不存在 | 該欄位改顯示「質押金額」`stakeAmount`。理由：真實存在、且是設計文件 §10.3 定義的信任訊號 |
| 鏈 Base | `chainId`（目前全系統單一鏈） | `supportedChains[0]` | 可用 | 以 chainId 對應鏈名稱 |
| 狀態 運行中 / 審核中 | `isActive`。**不存在「審核中」**：免審核，質押即上架 | 同上 | 可用 | 清單 API 只回傳 `isActive=true`，狀態一律為「運行中」；移除「審核中」 |

### 1.4 Provider dashboard 逐欄核對

| 欄位（現值） | 對應的真實資料 | 來源 | 後端可用 | 處置 |
|-------------|--------------|------|---------|------|
| 本月收益 $4,820 | `totalEarned`：**累計值，不是本月**；且在鏈下結算時就計入（含尚未上鏈入帳的部分） | `GET /v1/provider/{addr}/balance` | 可用 | 改為「累計收益」，單位 USDC（不是 $） |
| 註冊服務 3 | **一個地址只能註冊一次。** 「服務數」在協議中不存在 | — | 不存在 | 改為「鏈上可提領」`onChainBalance`。理由：供應商最需要的資金資訊，且出金上限以它為準（設計文件 §6.3） |
| 活躍用戶 128 | 不同使用者數。後端沒有統計 | — | 不存在 | 改為「進行中憑證」`activeMacaroons`（provider balance 端點已回傳） |
| （頁面前提）連線地址是否為供應商 | `GET /v1/providers/{addr}`：404 代表未註冊 | 可用 | — | 未註冊時顯示空狀態，不顯示 0（避免誤以為是無收益的供應商） |

`pageMeta.providerDashboard.description` 寫「管理服務、收益與 API Key」，同樣提到不存在的 API Key，需改字。

### 1.5 導覽列與登入頁

| 入口 | 目前行為 | 應有行為 | 依賴 |
|------|---------|---------|------|
| 導覽列「連接錢包」 | 無事件 | 開啟 Privy 登入；連線後改為顯示縮寫地址、網路標籤、中斷連線選項 | Privy App ID（§6 決策 1） |
| 導覽列「登入」 | 連到 `/login` | 不變；已連線時可保留或改為「儀表板」，維持原樣即可 | — |
| 登入頁「連接 Web3 錢包」 | 無事件 | 呼叫 Privy `login()`，成功後導向 `/dashboard` | 同上 |
| 登入頁「Email 登入」 | 無事件 | 同上；Privy 會為 Email 使用者建立嵌入式錢包 | Privy 後台需啟用 Email 登入方式 |

**登入的意義**：本系統後端沒有 session，所有寫入操作都是逐次簽名。「登入」在前端只代表「取得一個可簽名的錢包地址」。
Privy 的登入狀態是 Privy 自己的身份服務，**Gateway 不信任也不讀取 Privy token**。這點需在 UI 文案以外的程式註解中寫明，
避免日後有人把 Privy token 當成後端認證。

---

## 2. 階段 A 串接任務

### 2.0 任務總覽與順序

| 任務 | 內容 | 前置 |
|------|------|------|
| A1 | 環境設定、鏈設定與啟動一致性檢查 | B1、B2、B3 |
| A2 | 錢包連線（Privy）、帳戶與網路切換 | A1、Privy App ID |
| A3 | API client、型別、單位轉換、資料查詢 hooks | A1 |
| A4 | 使用者 dashboard | A2、A3 |
| A5 | Provider 清單 | A3 |
| A6 | Provider dashboard | A2、A3 |
| A7 | 資料同步狀態顯示 | A3、B2 |

A5 不需要錢包，可以最先完成並驗證整條「前端 → Gateway → Indexer → 鏈」的鏈路。

### 2.1 A1 環境設定與鏈設定

**環境變數**（`.env.example`、`config/env.example`）：

| 變數 | 範例 | 說明 |
|------|------|------|
| `NEXT_PUBLIC_API_BASE_URL` | `http://localhost:3001/v1` | **含 `/v1`**。目前範例值漏掉 `/v1`，所有請求都會 404 |
| `NEXT_PUBLIC_CHAIN_ID` | `11155111` | 預期鏈。值待決策（§6 決策 2） |
| `NEXT_PUBLIC_PRIVY_APP_ID` | （Privy 後台取得） | 已存在 |

合約地址**不放前端環境變數**。合約將因 F16~F20 重新部署，地址由 `GET /v1/meta`（B2）取得，避免前後端不一致。

**新增檔案**：`libs/config.ts`（讀取並驗證環境變數，缺值時在畫面顯示設定錯誤而非靜默失敗）、
`libs/chains.ts`（chainId → viem chain 物件與顯示名稱）。

**啟動一致性檢查**：應用載入時呼叫 `GET /v1/meta`，比對 `chainId` 與 `NEXT_PUBLIC_CHAIN_ID`。
不一致時顯示全站錯誤橫幅「前端設定的網路與 Gateway 不一致」，並停止顯示業務資料。
理由：兩邊不一致時畫面上的餘額屬於另一條鏈，任何數字都是錯的。

**測試**
1. 把 `NEXT_PUBLIC_CHAIN_ID` 設成與後端不同的值 → 預期出現不一致橫幅，dashboard 不顯示數字。
2. 移除 `NEXT_PUBLIC_API_BASE_URL` → 預期顯示設定錯誤，而不是空白頁或 404 迴圈。

### 2.2 A2 錢包連線（Privy）

**實作方式**
- 新增 `js/components/AppProviders.tsx`（`'use client'`），包住 `PrivyProvider` 與資料查詢 Provider；
  `index_html/layout.tsx` 以它包住 `children`。layout 其餘內容不變。
- Privy 設定：`loginMethods: ['wallet', 'email']`、`embeddedWallets.createOnLogin: 'users-without-wallets'`、
  `defaultChain` 與 `supportedChains` 只放預期鏈。
  （目前安裝 1.99.1，hook 名稱與參數實作時以該版本官方文件核對。）
- 新增 hook `useActiveWallet()`：回傳 `{ status, address, chainId, isCorrectChain, switchChain, disconnect }`。
  `status` 為 `loading | disconnected | connected`。多個錢包時取 Privy `useWallets()` 的第一個（最近連線者）。
- `package.json` 將 `viem` 列為直接依賴（目前只是 Privy 的間接依賴，版本不受控）。

**導覽列（最小調整）**
- 「連接錢包」按鈕：未連線時呼叫 `login()`；連線中顯示「連線中…」並停用（防止重複開啟）；
  已連線時改為顯示 `0x1234…abcd` 與網路名稱，點擊展開「複製地址」「中斷連線」。
- 錯誤網路時，地址旁顯示「錯誤網路」標示，點擊呼叫 `switchChain`。

**登入頁**：兩個按鈕都呼叫 `login()`，成功後 `router.replace('/dashboard')`；已登入者進入此頁直接導向 dashboard。
使用者在 Privy 視窗中取消時停留原頁，不顯示錯誤（取消不是錯誤）。

**帳戶與網路切換規則**（驗收重點）
- 所有查詢的快取鍵包含 `[chainId, address]`。地址改變時，舊地址的資料不得出現在畫面上，
  卡片回到載入狀態，直到新地址的資料到達。
- 不使用「沿用上一筆資料直到新資料到達」的設定，因為那正是會殘留上一個帳戶數字的行為。
- 中斷連線時清空整個查詢快取。
- 進行中的請求在地址改變時取消（AbortController），晚到的舊回應不會寫入畫面。

**必要的最小 UI 調整與理由**

| 調整 | 理由 |
|------|------|
| 按鈕狀態（連線中、已連線顯示地址） | 使用者需要知道目前以哪個地址檢視資料，否則無法判斷數字屬於誰 |
| 網路標示與切換 | 後續所有簽名操作都必須在預期鏈上；本階段雖無交易，錯誤網路仍需提示 |
| 中斷連線 | 切換帳戶與清除資料的必要入口 |

**測試**
1. 以 MetaMask 連線 → 導覽列顯示縮寫地址與網路名稱。
2. 以 Email 登入 → Privy 建立嵌入式錢包，導覽列顯示該地址。
3. 在 MetaMask 切換帳戶 → 導覽列地址更新；dashboard 先回到載入狀態，再顯示新帳戶數字（兩帳戶餘額需事先設成不同值以便辨識）。
4. 在 MetaMask 切到其他鏈 → 出現「錯誤網路」，點擊後跳出切換請求，切換成功後標示消失。
5. 拒絕切換網路 → 標示保留，不出現未處理的錯誤畫面。
6. 中斷連線 → dashboard 顯示「請先連接錢包」，重新連線後不閃現前一個帳戶的數字。

### 2.3 A3 API client、型別、單位轉換

**新增檔案**

| 檔案 | 內容 |
|------|------|
| `libs/api/client.ts` | `apiGet(path, { signal })`：組合 base URL、逾時 10 秒、解析錯誤格式 `{ code, message, requestId }`、處理 429 的 `Retry-After` |
| `libs/api/types.ts` | 對應 `Gateway_interface.yaml` 的回應型別。金額型別一律為 `string`（USDC 微單位） |
| `libs/api/errors.ts` | 錯誤碼對應中文訊息；網路錯誤（含 CORS 失敗）統一為「無法連線至 Gateway」 |
| `libs/format.ts` | 金額、地址、時間格式化 |
| `libs/hooks/*.ts` | `useMeta`、`useUserBalance`、`useUserMacaroonCount`、`useProviders`、`useProviderProfile`、`useProviderBalance` |

**資料查詢工具**：建議新增 `@tanstack/react-query`。理由是本階段的驗收重點（帳戶切換不殘留資料、請求取消、
輪詢、429 退避）它都有現成機制；自寫 hook 需要重新實作這些容易出錯的部分（§6 決策 3）。

**單位與格式規則**

| 資料 | API 格式 | 前端處理 |
|------|---------|---------|
| USDC 金額 | 字串，微單位（`"1500000"` = 1.5 USDC） | `formatUnits(BigInt(s), 6)`。**禁止 `Number()` / `parseFloat` 參與計算**。顯示時去除尾端 0，最多 6 位小數（微支付金額常低於 0.01） |
| 可能為 null 的金額 | `onChainBalance`、`awaitingSettlement` 在 RPC 失敗時為 `null` | 顯示「暫時無法取得」，**不得顯示為 0** |
| 時間 | **格式不一致**：`expiresAt`、`nextBatchEta`、`registeredAt` 為 Unix 秒；`createdAt`、`settledAt` 為 ISO 字串 | `libs/format.ts` 提供兩種解析函式，型別定義標明各欄位格式 |
| 地址 | 後端回傳 EIP-55 checksum | 顯示 `0x1234…abcd`；比較一律轉小寫或用 `isAddressEqual` |
| 分頁 | `{ page, pageSize, totalItems, totalPages }` | 只取總數時用 `pageSize=1` |

**請求預算**：Gateway 對每個地址每分鐘 30 次（`user_balance` 等）。輪詢頻率：
餘額 15 秒、Provider 清單 60 秒、`/meta` 15 秒，分頁隱藏時停止輪詢。遇 429 依 `Retry-After` 暫停該查詢。

**測試**（單元測試，建議 vitest）：`formatUsdc("1")` → `0.000001`；`formatUsdc("1500000")` → `1.5`；
`formatUsdc("123456789012345678")` 無精度損失；錯誤回應 `{code:40403}` 轉為對應中文訊息並保留 requestId；
`fetch` 拋出 `TypeError` 時轉為「無法連線至 Gateway」。

### 2.4 A4 使用者 dashboard

**對照**

| 卡片 | API | 欄位 | 顯示 |
|------|-----|------|------|
| 可用餘額（原「錢包餘額」） | `GET /v1/user/{addr}/balance` | `availableBalance` | 主數字；卡片下方小字顯示「圈存中 X ／ 鏈上 Y」（`lockedBalance`、`onChainBalance`） |
| 憑證總數（原「本月 API 呼叫」） | `GET /v1/user/{addr}/macaroons?page=1&pageSize=1` | `pagination.totalItems` | 主數字 |
| 進行中憑證（原「有效 API Key」） | 同第一列 | `activeMacaroons` | 主數字 |

認證：無（端點公開，見 §5.2 的隱私說明）。請求不需要簽名。

**實作**：`index_html/dashboard/page.tsx` 保留為 server component（PageHeader 不變）；卡片網格抽到新的 client 元件
`js/components/dashboard/UserStatCards.tsx`，**沿用原本的 className 與排版**，只把常數換成 hook 資料。

**狀態行為**

| 狀態 | 顯示 |
|------|------|
| 未連線 | 卡片保留，數字位置顯示「—」，網格上方一行「請先連接錢包」與連線按鈕 |
| 載入中 | 數字位置顯示骨架；不顯示上一個帳戶的值 |
| 成功、全為 0 | 顯示 0，並附一行「尚無入金紀錄」 |
| `onChainBalance` 為 null | 小字顯示「鏈上餘額暫時無法取得」 |
| 失敗 | 卡片內顯示錯誤訊息與「重試」按鈕；顯示 requestId 供回報 |
| 429 | 顯示「請求過於頻繁，X 秒後自動重試」 |

「圈存中 / 鏈上」小字的理由：出金上限是 `min(熱帳本, 鏈上)`（設計文件 §3），且鏈上最多落後一小時。
只顯示單一數字會讓使用者誤以為可以全數提領。

**測試**（環境：B4 部署的本機鏈 + Gateway + Indexer）
1. 新錢包連線 → 三張卡皆為 0，有「尚無入金紀錄」；瀏覽器網路面板可見對 `{API}/user/{addr}/balance` 的 200 回應。
2. 以該錢包執行 `cast send <USDC> "approve(address,uint256)" <Vault> 5000000` 與
   `cast send <Vault> "deposit(uint256)" 5000000` → Indexer 達到確認數後，15 秒內可用餘額顯示 5、鏈上顯示 5。
   在 Indexer 追上之前，A7 的同步狀態顯示「落後」，可用餘額仍為 0（不提前顯示）。
3. 以 B4 的示範腳本為該錢包簽發一張憑證 → 進行中憑證變為 1、憑證總數變為 1、可用餘額減去圈存額、圈存中增加。
4. 停止 Gateway → 卡片顯示「無法連線至 Gateway」與重試按鈕；重新啟動後按重試恢復。
5. 把 Gateway 的 `RPC_URL` 改成無效值並重啟 → 鏈上餘額小字顯示「暫時無法取得」，不是 0。
6. 帳戶切換、中斷連線依 A2 測試 3、6。

### 2.5 A5 Provider 清單

**對照**：`GET /v1/providers?page=1&pageSize=24`

| 卡片欄位 | 來源 | 顯示 |
|---------|------|------|
| 名稱 | `endpointUrl` | 主機名稱（`new URL(...).host`）；下方小字縮寫地址 |
| 類別 | `tags[0]` | 有值才顯示（目前永遠為空，見 B6） |
| 價格位置 | `stakeAmount` | 標籤由「單次調用」改為「質押」，值為 USDC |
| 鏈 | `supportedChains[0]` | 鏈名稱 |
| 狀態 | `isActive` | 「運行中」。移除「審核中」分支 |

認證：無。不需錢包。

**實作**：`providers/page.tsx` 的卡片迴圈抽到 client 元件，className 不變；刪除 `js/data/providers.ts`，
避免任何失敗路徑退回 mock 資料。

**狀態**：載入中顯示卡片骨架；清單為空顯示「目前尚無已註冊的供應商」；失敗顯示訊息與重試。
筆數超過一頁時，本階段只顯示第一頁並註明總數（分頁 UI 屬於 C）。

**測試**
1. 空資料庫 → 顯示空狀態，不顯示任何範例卡片。
2. `cast send <USDC> "approve(address,uint256)" <Registry> 100000000`、
   `cast send <Registry> "registerProvider(string,bytes,string,uint256)" "https://p1.example" 0x "" 100000000`
   → Indexer 確認後，60 秒內出現卡片：名稱 `p1.example`、質押 100 USDC、鏈名稱正確、運行中。
3. 該供應商 `initiateUnstake()` → 下次輪詢後卡片消失（清單只含 `isActive=true`）。
4. 停止 Gateway → 錯誤狀態與重試。

### 2.6 A6 Provider dashboard

**對照**

| 卡片 | API | 欄位 |
|------|-----|------|
| 前提：是否為供應商 | `GET /v1/providers/{addr}` | 404 = 未註冊；`cooldownEnd` 非 null = 退出中 |
| 累計收益（原「本月收益」） | `GET /v1/provider/{addr}/balance` | `totalEarned` |
| 鏈上可提領（原「註冊服務」） | 同上 | `onChainBalance`（null 時「暫時無法取得」） |
| 進行中憑證（原「活躍用戶」） | 同上 | `activeMacaroons` |

**狀態**：未連線 →「請先連接錢包」；已連線但 404 →「此地址尚未註冊為供應商」（不顯示 0）；
退出中 → 卡片上方提示「解質押冷卻中，至 {日期}」；其餘同 A4。

本階段**不顯示** `isFrozen`：F18 將把「全額凍結」改為「只保留爭議金額」，欄位語意會變，等 F18 完成後於 C 處理。

**測試**
1. 未註冊錢包 → 顯示未註冊狀態。
2. A5 測試 2 的供應商錢包 → 三張卡片顯示 0。
3. 以 B4 示範腳本完成一次「簽發 → 供應商回報 0.4 USDC」 → 累計收益 0.4、進行中憑證回到 0；鏈上可提領仍為 0。
4. 等待結算批次上鏈（測試時把 `SETTLEMENT_INTERVAL_MS` 設為 60000）→ 鏈上可提領變為 0.4 減手續費。
   此測試同時驗證「鏈下已結算」與「鏈上已入帳」兩個階段在畫面上被分開呈現。

### 2.7 A7 資料同步狀態

**為何需要**：Indexer 追上鏈之前，後端回傳的是舊資料。沒有同步資訊時，畫面無法分辨「還沒同步」與「真的沒有變化」，
使用者剛入金卻看到 0，會以為入金失敗。

**實作**：dashboard 與 Provider dashboard 的卡片網格下方加一行小字：
「資料同步至區塊 {indexedBlock}（{同步中 / 落後 N 個區塊}）」。資料來自 `GET /v1/meta` 的 `indexer` 欄位（B2）。

**四種狀態的定義**（本階段只用到後兩種，前兩種供 C 的交易流程沿用）：

| 狀態 | 判定條件 |
|------|---------|
| 請求已送出 | 錢包回傳交易 hash |
| 交易已確認 | 收據狀態成功，且確認數達到後端要求（ETH 12、L2 1，與 Indexer 相同） |
| 後端已同步 | `meta.indexer.indexedBlock >= 收據區塊`，**且**目標資料已出現在對應 API（例如交易出現在 `/user/{addr}/transactions` 且狀態為 SUCCESS） |
| 畫面已更新 | 上述 API 重新查詢完成並寫入畫面 |

只有到「畫面已更新」才能顯示完成訊息。

**測試**：暫停 Indexer → 同步狀態顯示落後區塊數持續增加；恢復後回到「同步中」。

---

## 3. 後端與合約可用性核對

### 3.1 本階段使用的端點

| 端點 | 狀態 | 受 F16~F20 影響 | 備註 |
|------|------|----------------|------|
| `GET /v1/user/{addr}/balance` | 可用 | 否 | — |
| `GET /v1/user/{addr}/macaroons` | 可用 | 僅可能新增狀態值 | 型別需容許未知狀態字串 |
| `GET /v1/providers` | 可用 | 否 | `tags` 永遠為空 |
| `GET /v1/providers/{addr}` | 可用 | 否 | `openapiSpec` 永遠為 null（見 3.2） |
| `GET /v1/provider/{addr}/balance` | 可用 | `isFrozen` 語意會變 | 本階段不使用該欄位 |
| `GET /v1/x402/supported` | 可用 | 否 | 可作為 `/meta` 完成前的暫代鏈檢查 |
| `GET /v1/meta` | **不存在** | — | B2 |

### 3.2 本次審查發現的後端問題

| 問題 | 影響 | 處置 |
|------|------|------|
| Gateway 沒有任何 CORS 設定 | 瀏覽器直接呼叫一律被擋，前端無法取得任何資料 | B1 |
| 後端預設 `PORT=3000`，與 Next.js 開發伺服器相同；前端範例指向 3001 且缺 `/v1` | 本機無法同時啟動，或請求打錯位置 | B3 |
| 沒有公開的鏈設定與 Indexer 進度端點；`/health` 不含 chainId | 前端無法驗證網路一致性，也無法誠實顯示資料新鮮度 | B2 |
| `foundry/script/` 為空，七個合約的部署與角色設定只存在測試程式中 | 無法建立真實測試環境，驗收無從進行 | B4 |
| OpenAPI 規格從未被抓取（`setOpenapiSpec` 沒有任何呼叫者），`tags` 寫死為空 | Provider 沒有名稱、類別、定價來源；Bazaar 格式輸出也因此缺少描述 | B6（選配） |
| 若改用 Next.js rewrites 代理繞過 CORS：未設 `trust proxy`，所有請求的 `req.ip` 都會是代理位址 | 沒有地址參數的端點（`/providers`）退回以 IP 限流，所有使用者共用同一個每分鐘 30 次的額度 | 不採代理方案；若部署時 Gateway 位於負載平衡器後方，B1 一併設定 `trust proxy` |
| 讀取端點皆無認證，任何人可查任何地址的餘額、憑證與交易紀錄 | 隱私 | 見 §5.2，屬設計說明，不在本階段加認證 |
| `WithdrawRequest(account, amount, timestamp)` 沒有請求 nonce | 簽名可在時間窗口內重放，再次扣減熱帳本並簽出新 proof（資金仍回到本人，影響低） | 列入 C 的出金流程前置修正 |
| `totalEarned` 在鏈下結算時累加，含未上鏈部分；爭議退款時不扣減（Indexer 已知缺漏） | 「累計收益」可能高於實際 | A6 標籤用「累計收益」並以小字註明「含待上鏈」；退款扣減屬既有 P1 修正 |

---

## 4. 相依工作（B）

| 任務 | 必要性 | 內容 | 阻擋 |
|------|--------|------|------|
| **B1 CORS** | 必要 | `cors` 中介層，允許來源由環境變數 `CORS_ORIGINS` 設定（不使用 `*`）；方法 GET/POST；允許標頭 `Content-Type`、`X-Request-Id`；暴露標頭 `X-Request-Id`、`X-RateLimit-Limit`、`X-RateLimit-Remaining`、`Retry-After`。部署於代理後方時設定 `trust proxy` | A1 起全部 |
| **B2 `GET /v1/meta`** | 必要 | 公開、限流。回應：`{ chainId, caip2, contracts: { vault, usdc, registry, dispute, exitManager }, usdcDecimals: 6, settlementIntervalSec, maxMacaroonTtl, indexer: { indexedBlock, headBlock, lagBlocks, requiredConfirmations, updatedAt } }`。`indexedBlock` 取各 IndexerCursor 的最小值 | A1、A7 |
| **B3 Port 與範例設定** | 必要 | 後端範例改 `PORT=3001`；前端範例改 `http://localhost:3001/v1`；兩邊 README 註明 | A1 |
| **B4 部署腳本與示範資料腳本** | 必要（驗收前提） | `foundry/script/Deploy.s.sol`：部署七個合約、設定全部角色與附署者、輸出地址 JSON 供 Gateway 讀取；支援本機 anvil 與測試網。`Backend/scripts/demo-activity.js`：以測試私鑰完成「prepare → 簽 LockAuthorization → 簽發 → 供應商簽 UsageReport 回報」。私鑰只取自 anvil 預設帳號或 `.env`，不寫入版控 | A4 測試 3、A6 測試 3~4 |
| B5 時間區間統計 | 選配 | `GET /v1/user/{addr}/macaroons?since=` 或摘要端點。若產品確認需要「本月」數字才做 | 無（A4 已改用總數） |
| B6 Provider metadata | 選配 | 抓取 `openapiURI`（https 限定、私有網段封鎖、大小與逾時上限）並快取；以 `info.title` 為名稱、`x-x402.tags` 為類別、`x-x402.pricing` 為定價，並在設計文件 §6 定義此慣例 | 無（A5 已改用 endpoint 主機名與質押） |

**與合約修正的關係**：B4 的部署腳本會隨 F16~F20 修改合約而需要更新，但 A 的程式碼不依賴合約介面，只依賴 B2 提供的地址。
B4 的示範腳本在 F17（憑證格式）完成後需要改寫，屆時 A4 測試 3、A6 測試 3 需要重跑。

---

## 5. 後續階段（C）

### 5.1 尚無介面的流程：API / 合約審查結果

| 流程 | 合約 | 後端 API | 可否開始做 UI | 待解決 |
|------|------|---------|--------------|--------|
| 入金 | 可用（USDC `approve` + `Vault.deposit`） | 不需要，Indexer 已處理 `Deposit` | 可以 | 跨鏈入金（CCTP）的 `SolverFunded` Indexer 未處理（既有 P1） |
| 使用者出金 | 可用（`Vault.userWithdraw`） | 可用（`POST /user/{addr}/withdraw`，簽 `WithdrawRequest`） | 建議先修 | 補請求 nonce（§3.2）；UI 必須說明出金上限與最多一小時的入帳延遲 |
| Provider 註冊 / 更新 / 解質押 | 可用 | 不需要（Indexer 處理） | 可以 | metadata 慣例（B6）未定，註冊表單無法填寫名稱與類別 |
| Provider 出金 | 可用 | 可用 | 等 F18 | 凍結語意將由全額改為只保留爭議金額 |
| 憑證簽發（prepare / issue） | — | 可用 | 等 F17 | 憑證格式將改為 ECDSA 附署；主要使用者是 AI agent（SDK），不一定需要網頁介面 |
| 爭議 | 將重新設計 | **6 個端點皆未實作** | 等 F18、F20 | 開爭議改為出示結算 Merkle 證明 |
| Exit | 可用 | `/exit/prepare` 未實作 | 等 F16 | F16 修正前 exit 可被假結算架空，此時做 UI 等於提供不可靠的保證 |
| 交易紀錄 / 憑證列表 | — | 可用（`/transactions`、`/macaroons`） | 可以 | 既有畫面沒有列表區塊，屬新增功能 |

**建議的 C 順序**：入金 → Provider 註冊 → 交易與憑證列表 → 使用者出金 → Provider 出金 → Exit → 爭議。
前三項沒有阻擋因素；後四項依賴後端修正或合約重新設計。

**WebSocket**：本階段不需要。資料變化頻率由 Indexer 輪詢（5 秒）與結算週期（1 小時）決定，15 秒輪詢已足夠。
C 的交易流程以 §2.7 的四段狀態，搭配「等待期間提高 `/meta` 輪詢頻率」即可滿足；屆時再評估是否值得引入 WebSocket。

### 5.2 隱私說明（設計層面，非本階段工作）

讀取端點沒有認證。這不是遺漏，而是目前設計的自然結果：入金、出金與（F16 修正後的）逐筆結算都是鏈上公開事件，
使用者與哪個供應商交易、金額多少，本來就能從鏈上推得。替 API 加上登入機制只能擋住鏈下多出的少量資訊
（未結算、已過期的憑證），卻需要新增一整套 session 認證。建議在設計文件明確寫出此隱私模型，而不是在前端補認證。

### 5.3 與設計不符的頁面文案（交由產品或內容審查）

以下屬行銷或文件內容，不在本階段修改範圍，但與目前設計衝突：

| 位置 | 文案 | 衝突 |
|------|------|------|
| 首頁「支援的區塊鏈」 | 列出 Solana | 系統只支援 EVM |
| 首頁特色、Hero | 「Macaroons 授權，細粒度權限控制與批准委派」 | 委派（attenuation）未實作，且 F17 將以 ECDSA 憑證取代 Macaroon |
| 首頁 PoC | caveat 積木含「次數限制」「用途限制」 | 協議沒有這兩種限制 |
| 首頁統計 | 「10s 儲值」「90% Gas 節省」「6+ 鏈」 | 目前為單鏈部署，數字無實測依據 |
| Provider dashboard 頁面說明 | 「管理服務、收益與 API Key」 | 無 API Key（本階段需改，見 §1.4） |
| `lang/pages.ts` dashboard 說明 | 「查看餘額、訂單紀錄與 API 使用狀態」 | 無訂單與 API 使用資料 |

---

## 6. 需要決策的事項

**決策結果（2026-10-03）**：第 1 項 Privy App ID 已由使用者設定；第 2~6 項採用建議
（Base Sepolia、`@tanstack/react-query`、同意 6 項標籤調整、價格欄改顯示質押金額、本階段不處理 B5 與 B6）。
Email 登入是否保留未另行指示，依原介面保留。

| # | 事項 | 建議 | 說明 |
|---|------|------|------|
| 1 | Privy App ID 與登入方式 | 由你在 Privy 後台建立應用，允許來源加入 `http://localhost:3000` 與正式網域，啟用 Wallet 與 Email | 這是外部帳號設定，需由你操作。若不需要 Email 登入，A2 可只保留錢包方式，登入頁的 Email 按鈕則需決定隱藏或保留 |
| 2 | 測試網 | Base Sepolia（84532） | 與 Defect_Fix_Plan 決策 7「只部署 L2」一致；目前後端預設是 Sepolia L1 |
| 3 | 資料查詢工具 | `@tanstack/react-query` | 帳戶切換隔離、請求取消、輪詢、退避都有現成機制 |
| 4 | §1.2~§1.4 的 6 項標籤調整 | 同意 | 不調整就只能顯示假數字或錯誤語意的數字 |
| 5 | Provider 卡片「價格」位置改為「質押」 | 同意，定價待 B6 | 協議沒有定價資料 |
| 6 | B5、B6 是否於本階段一併處理 | 不處理 | 皆非 A 的必要條件 |

---

## 7. 本階段完成條件

**A 完成**需同時滿足：

1. A1~A7 全部任務的測試步驟，在 B4 部署的真實環境（本機 anvil 或測試網 + Gateway + Indexer + PostgreSQL + Redis）中通過。
2. 瀏覽器網路面板中，所有業務數字皆來自 `NEXT_PUBLIC_API_BASE_URL` 指向的 Gateway；原始碼中不存在 mock 資料匯入
   （`js/data/providers.ts` 已刪除，dashboard 不含寫死數字）。
3. 帳戶切換、中斷連線後，畫面不出現前一個帳戶的資料（A2 測試 3、6）。
4. Gateway 停止、RPC 失效、Indexer 落後時，畫面顯示可理解的狀態且可重試，不顯示 0 或成功假象（A4 測試 4、5，A7）。
5. 外部交易（`cast` 入金、註冊）確認且 Indexer 同步後，畫面在一個輪詢週期內正確更新（A4 測試 2、A5 測試 2）。
6. `next build` 通過，但**不單獨作為完成依據**。

**B 完成**：B1~B4 合併，且 A 的測試使用的是它們產出的真實環境。

**C** 不列入本階段完成條件。
