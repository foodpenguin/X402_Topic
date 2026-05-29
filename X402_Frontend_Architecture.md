# X402 跨鏈微支付協議 — 前端介面系統架構文件

> **版本**: v1.20
> **最後更新**: 2026-05-29
> **適用範圍**: React Frontend + Vite + TypeScript 全介面設計規格
> **對應後端版本**: Gateway API v1.2 / x402-protocol Specification
> **設計語言**: React 19 + TypeScript + Tailwind CSS (v4) + Motion (Playful Retro Game Style)

---

## 目錄

1. [設計哲學與視覺系統](#1-設計哲學與視覺系統)
   - 1.1 [核心設計方向：復古機警點陣風 × 高對比金融科技](#11-核心設計方向復古機警點陣風--高對比金融科技)
   - 1.2 [色彩系統 (Design Tokens)](#12-色彩系統-design-tokens)
   - 1.3 [字體系統 (Typography)](#13-字體系統-typography)
   - 1.4 [動畫與互動原則](#14-動畫與互動原則)
   - 1.5 [UI 元件風格規範](#15-ui-元件風格規範)
2. [技術架構總覽](#2-技術架構總覽)
   - 2.1 [技術堆疊](#21-技術堆疊)
   - 2.2 [智能合約結構與關聯](#22-智能合約結構與關聯)
   - 2.3 [前端目錄結構](#23-前端目錄結構)
3. [頁面路由與佈局結構](#3-頁面路由與佈局結構)
4. [核心業務數據流 (Data flow)](#4-核心業務數據流-data-flow)
   - 4.1 [階段 A：供應商狀態更新與同步 (Registry Sync)](#41-階段-a供應商狀態更新與同步-registry-sync)
   - 4.2 [階段 B：存取存儲授權與 L402 憑證簽發 (L402 Macaroon Authorization)](#42-階段-b存取存儲授權與-l402-憑證簽發-l402-macaroon-authorization)
   - 4.3 [階段 C：直連模式自主服務交互 + 端對端加密 (Direct Mode & E2EE)](#43-階段-c直連模式自主服務交互--端對端加密-direct-mode--e2ee)
   - 4.4 [階段 D：離線用量回報與防重放核銷 (Usage Report & Offline Verification)](#44-階段-d離線用量回報與防重放核銷-usage-report--offline-verification)
5## 1. 設計哲學與視覺系統

### 1.1 核心設計方向：暖色復古主機美學 × 精煉智慧合約清算

**設計定位**：
這是一個運行在區塊鏈上的 AI 支付基礎設施。本系統打破傳統冰冷、刻板的深暗色 Web3 儀表板，採用 **亮色復古街機與 GameBoy 點陣質感 (Retro 8-Bit UI)**。利用溫暖的主色 F6F1E9 沙色、耀眼黃（FFD93D）、活力橘（FF9A00）與巧克力深褐色（4F200D）邊框，傳遞出安全、硬核、極簡專業的精準感。同時融入來自進階 Tailwind Templates (Syntax風格) 的輕量現代化高層次邊界排版，保留高級科技簡約質感。

**三大核心交互要素**：
1. **極度直觀操控**：UI 完美融合「一鍵測試連接」與「一鍵水龍頭」，大幅降低新用戶在 Web3 操作時的摩擦。
2. **零閃爍 (Static Refresh) 資訊更新**：各通道狀態及計費數據變更採局部 state 刷新，拒絕大面積重新彩繪以確保優異效能。
3. **無縫微型厚重邊界 (Thick Offset Borders)**：所有視角卡片與控制按鈕皆配置加粗之 `border-2 border-[#4F200D]` 框線，具備極強的手繪物理按壓感。

---

### 1.2 色彩系統 (Design Tokens)

本視覺系統經高對比輕量化重構，徹底排除閃爍的螢光綠與幽暗 Void 底色，擁抱溫暖護眼大地配色：

```css
:root {
  /* === 主色調 === */
  --color-canvas-bg: #F6F1E9;         /* 暖沙色 — 全局網底與網格 */
  --color-accent-yellow: #FFD93D;     /* 耀眼黃 — 主要按鈕 (CTA) / 活躍狀態 */
  --color-accent-orange: #FF9A00;     /* 活力橘 — 次要標籤指示 / 正進行扣款 */
  --color-deep-brown: #4F200D;        /* 深褐巧克力 — 所有框架粗黑邊與文字色 */

  /* === 紙張卡片主背景 === */
  --color-sheet-bg: #FFFFFF;          /* 純白實體盒板材底色 */
  --color-surface-dim: #F6F1E9;       /* 偏調淡卡其，用於輸入框與次要按鈕背景 */

  /* === UI 語意輔助色 === */
  --color-success: #1B5E20;           /* 森林翠綠 — 交易完成與安全同步 */
  --color-success-bg: rgba(255, 217, 61, 0.2); /* 成功微發光底色 */
  --color-error: #D32F2F;             /* 鐵鏽緋紅 — 通道錯誤、Dispute 爭端退款 */
  --color-warning: #FF9A00;           /* 活力橘黃 — 待補充圈存 */
  --color-info: #0D47A1;              /* 皇家水藍 — 技術細節與白皮書標籤 */
}
```�高度客製化」的開源玩具極客氛圍。同時融入流暢微動效與即時診斷主機（Terminal），保證金融科技的高保真精密感。

**三大核心交互要素**：
1. **控制層與數據層分離**：UI 直觀展現「直連模式 (Direct Mode)」，讓用戶明確感知數據直接流向 AI 服務，不透過第三方網關。
2. **零氣費 (Gasless) 霓虹質感**：當用戶切換至 Gasless 託管時，觸發耀眼黃脈衝光。
3. **無縫微型卡片落差陰影 (Offset Borders)**：所有按鈕和卡片外框均採用 `#4F200D` 深褐色的加粗 `border-2`，並帶有 4px 的非對稱立體陰影。

---

### 1.2 色彩系統 (Design Tokens)

本視覺系統深度對應並融合了精煉懷舊配色的調性：

```css
:root {
  /* === 主色調 === */
  --color-canvas-bg: #F6F1E9;         /* 暖沙復古拉絲 — 主背景 */
  --color-accent-yellow: #FFD93D;     /* 耀眼能量黃 — 主 CTA (Primary Accent) / 活躍節點 */
  --color-accent-orange: #FF9A00;     /* 活力暖陽橘 — 次要懸停 (Secondary Accent) / 結算中 */
  --color-deep-brown: #4F200D;        /* 深巧克力褐 — 所有卡片黑邊框 (Border, Title)、主文字 */

  /* === 紙張卡片主背景 === */
  --color-sheet-bg: #FFFFFF;          /* 卡片背景與彈窗主面板板材底色 */
  --color-surface-dim: #F6F1E9;       /* 偏調淡卡其，用於輸入框背景與次要置灰層 */

  /* === UI 語意輔助色 === */
  --color-success: #1B5E20;           /* 森林翠綠 — 用於 Gasless 成功、網絡正常 */
  --color-success-bg: #FFD93D/20;  /* 成功微發光底色 */
  --color-error: #D32F2F;             /* 鐵鏽緋紅 — 錯誤/危險/出金 */
  --color-warning: #FF9A00;           /* 活力橘黃 — 待補充質押、警告警告 */
  --color-info: #0D47A1;              /* 皇家電藍 — 底層 RPC 節點健康度、跨鏈意圖等資料 */

  /* === USDC 品牌代幣表示 === */
  --color-usdc: #2775CA;              /* USDC 官方視覺藍 */
  --color-usdc-light: #5B9FDE;
}
```

---

### 1.3 字體系統 (Typography)

*   **標題與技術數字顯示 (Display & Metrics)**：`Space Grotesk` 搭配 `Orbitron`（亮色系下重置為等寬字），建立起街機點陣和高頻率餘額跳動的科技張力。
*   **地址、簽名、Hash 與代碼日誌 (Technical Monospace)**：`JetBrains Mono` 或 `IBM Plex Mono`。所有 0x 地址與 cryptographic signatures 強制採用等寬排版。
*   **操作 UI 介面正文 (Body UI)**：`DM Sans` 或 `Inter`。

---

### 1.4 動畫與互動原則

```typescript
export const motionConfig = {
  // 網格卡片浮起與厚重陰影變更
  cardHover: {
    transform: 'translate(-2px, -2px)',
    boxShadow: '6px 6px 0px 0px #4F200D',
  },
  
  // 數字更新：高頻率微支付 USDC 使用量更新時（如：$0.0001 的微幅跳動），數字觸發向上滾動
  numberBounce: {
    y: [0, -4, 0],
    transition: { duration: 0.15, ease: 'easeOut' }
  },
  
  // 跨鏈極速 Solver：計時器的倒計時，帶有流動的淡色像素進度充能條
  chargerFlow: {
    backgroundPosition: ['0% ', '100%'],
    transition: { repeat: Infinity, duration: 1.5, ease: 'linear' }
  }
};
```

---

### 1.5 UI 元件風格規範

| 元件 | 樣式規格 |
|------|---------|
| **主要操作按鈕 (Primary)** | 背景為 `var(--color-accent-yellow)`，帶 2px `var(--color-deep-brown)` 外框。Hover 時變更為 `var(--color-accent-orange)`。 |
| **次要操作按鈕 (Secondary)** | 背景為白，帶 2px 深褐邊框。Hover 時變更為與主色背景淡化的卡其灰疊加。 |
| **輸入框 (Input Filed)** | 背景 `var(--color-sheet-bg)`，邊框 `var(--color-deep-brown)`，Focus 時邊框加粗且陰影向外偏移。 |
| **數據卡片 (Metro Card)** | 採用純白實體盒（White Box），外加深褐黑色實邊框與非對稱右下方下移陰影，呈現俐落、優雅的手繪感玩具卡片風格。 |
| **網格點陣底紋 (Dot Grid)** | 全螢幕平鋪 20px * 20px 點陣。 |

---

## 2. 技術架構總覽

### 2.1 技術堆疊
*   **前端 SDK 與視窗框架**：React 19 + TypeScript 5.8 + Tailwind CSS v4 + Motion
*   **錢包管理與身份核心 (Wallet ID)**：**Privy SDK** (一鍵生成內建式 ERC-4337 嵌入式智能賬戶)
*   **多鏈代付中繼器 (Gasless Paymaster)**：**Biconomy Bundler + Paymaster API**
*   **區塊鏈交互底層**：`viem v2` & `wagmi v2` (安全、快速的 RPC 請求封裝)
*   **即時狀態與日誌中心 (Diagnostic)**：Zustand 5 結合原生 WebSocket 客戶端

---

### 2.2 智能合約結構與關聯

x402 協議層由以下智能合約協同工作，前端介面深度對照這些鏈上邏輯：
1.  **Registry Contract (註冊合約)**：記錄所有通過審查並質押（如：質押 10 USDC）的 AI 供應商名單、E2EE X25519 的通信公鑰以及 OpenAPI 端點描述。
2.  **Settlement Contract (結算與託管合約)**：用戶入金資金存儲池，處理資金圈存，校驗來自 Gateway Gateway 密鑰簽署的 Batch Settlement / Withdraw Proof 後放款。
3.  **CCTP Core / Multi-swap (跨鏈及多代幣適配器)**：官方 Circle CCTP 跨鏈通道交互，以及當用戶沒有 USDC 時，自動 Zap In 的 DEX 路由（如：1inch）。
4.  **Solver Pool (求解器流動性池)**：Solver 質押流動性，為跨鏈用戶先行代墊資金。

---

### 2.3 前端目錄結構

```
src/
├── app/                          # Next.js App Router (可替換為 React SPAs)
├── components/
│   ├── web3/                     # Privy 錢包連結組件 (WalletConnector)
│   ├── layout/                   # 懷舊點陣佈局外層
│   └── features/                 # 核心模擬看板 (看板、模擬、控制台)
│       ├── PaymentSimulator      # x402 仿真流調用終端
│       ├── ChannelMonitor        # 開放通道與心跳生命儀
│       ├── ConsoleLogger         # 密碼學 sequence 日誌觀察窗
│       └── ArchitectureVisualizer# 交互式 SVG 多層協議流觀察板
```

---

## 3. 頁面路由與佈局結構

前端將多個介面模組整合於單一的高飽和、無縫分流看板中：
```
┌─────────────────────────────────────────────────────────────────────────────────┐
│ [Coins-Logo] x402 AI Micropayments (v1.1.0 Stable)     [WS LIVE] [0x3abf...98f4]│
├─────────────────────────────────────────────────────────────────────────────────┤
│                                                                                 │
│  ┌───────────────────────────────┐ ┌─────────────────────────────────────────┐  │
│  │                               │ │                                         │  │
│  │   1. Web3 錢包託管 & 鑄造龍頭 │ │   2. x402 Stream 微支付模擬器 (Sandbox) │  │
│  │   - 鏈路切換 / 餘額動態變更   │ │   - 啟動 API 即時流 / 調整字元費率 & BPS    │  │
│  │   - Faucet 測試代幣發放       │ │   - 模擬 off-chain crypt 簽名傳輸            │  │
│  │                               │ │                                         │  │
│  └───────────────────────────────┘ └─────────────────────────────────────────┘  │
│                                                                                 │
│  ┌───────────────────────────────────────────────────────────────────────────┐  │
│  │                                                                           │  │
│  │   3. 協議心跳生命儀與質押監控 (Channel Monitor)                            │  │
│  │   - 監控當前活躍 AI channel 及可用 USDC 安全線 (心臟計數圖)               │  │
│  │                                                                           │  │
│  └───────────────────────────────────────────────────────────────────────────┘  │
│                                                                                 │
│  ┌───────────────────────────────┐ ┌─────────────────────────────────────────┐  │
│  │                               │ │                                         │  │
│  │   4. 交互式 SVG 協議流視覺面板│ │   5. Ledger_Console 診斷終端 (Observer) │  │
│  │   - 實時點擊觀測與數據流向剖析│ │   - 監聽 socket 與智能合約觸發 sequence 日誌 │  │
│  │                               │ │                                         │  │
│  └───────────────────────────────┘ └─────────────────────────────────────────┘  │
│                                                                                 │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

## 4. 核心業務數據流 (Data flow)

下圖與規格描述了前端與 Gateway 後端、API 供應商之間，完整的 L402 離線授權與端對端數據交付流：

```
 [ 使用者 / Frontend ]           [ 平台 Gateway (後端) ]          [ API 服務 (供應商端) ]
         │                              │                               │
         │ (階段 A) 同步服務列表/SDK公鑰  │                               │
         ├─────────────────────────────>│                               │
         │                              │                               │
         │ (階段 B) 請求授權 (Permit 簽署)│                               │
         ├─────────────────────────────>│                               │
         │ <────────────────────────────┤ (計帳並圈存押金，簽發 Macaroon) │
         │   L402 Macaroon 憑證回傳      │                               │
         │                                                              │
         │ ──────────── (階段 C) 直連 P2P / X25519 端對端加密端點 ──────────────>│
         │   POST /api/generate_stream (帶 L402 Macaroon 憑證)          │
         │ <────────────────────────────────────────────────────────────┤ 
         │   回傳 AI character stream（毫秒級回報）                     │
         │                                                              │
         │                              │<───────── (階段 D) ───────────┤
         │                              │  Provider 定期回傳用量並核銷   │
         │                              ├───────────────────────────────┤
         │                              │ 驗證簽名，寫入 settled，多退少補 │
```

### 4.1 階段 A：供應商狀態更新與同步 (Registry Sync)
1.  **Gateway 監聽與啟動**：Gateway 後端自動與鏈上 `Registry Contract` 同步當前質押高於 10 USDC 且白名單狀態活躍的 Provider。
2.  **前端請求**：前端加載時，直接呼叫 `GET /api/providers` 獲取最新的 OpenAI URL, Unit Price 及 X25519 臨時通信公鑰，不再經過鏈上 RPC 重複拉取，完全免去 Web3 的讀取延遲 (0.2s vs 鏈上 3s)。

### 4.2 階段 B：存取存儲授權與 L402 憑證簽發 (L402 Macaroon Authorization)
1.  **前端訪問意向**：當用戶決定與某一個供應商建立連接時，前端觸發向 Gateway 後端的 `/api/auth/macaroon` Post 請求。
2.  **餘額與圈存邏輯**：Gateway 檢索 Redis 中的用戶 Available 餘額。若足夠，則將對應的高階溢出額度 (Cap Out) 在 Redis 中進行「圈存鎖定 (Escrow Lock)」，此限額為該憑證允許的最大透支款。
3.  **L402 Macaroon 與驗證密鑰簽發**：Gateway 使用平台保管的 ECDSA 私鑰派生第三代帶有限制 Caveats 的 **Macaroon Token**，並配合 ECDH 临时通信密鑰，將 L402 的標準 Token 回傳給前端。

### 4.3 階段 C：直連模式自主服務交互 + 端對端加密 (Direct Mode & E2EE)
1.  **數據主權直連 (Direct Mode)**：前端**直接向 API 服務供應商 endpoint**（如 `https://provider-api.xyz`）發起高頻率 HTTP POST 生產請求。
2.  **端對端加密 (E2EE)**：為防止 HTTP 中間人或 Gateway 平台偷竊用戶 API Prompt 的隱私資訊，前端在本地讀取 Registry 中供應商的 **X25519 Public Key**，利用 ECDH 派生對稱金鑰（AES-GCM），對輸入 Prompt 文本在瀏覽器本地完成加密。
3.  **Provider SDK 攔截與解析**：Provider 端中介軟體 (SDK) 攔截 HTTP 封包，讀取 `Authorization: L402 <Token>`。因 SDK 內建有 Gateway 的網關驗證公鑰，供應商可在**完全不與 Gateway 後端通信的情況下，本地離線驗證該 L402 Macaroon 的 signature 有效性與過期時間**，大幅消除了 API 接單延遲。
4.  **按計量服務交付**：Provider 交付 AI 生成流（E2EE 加密格式流），並在背景按字元數、Token 數累計。

### 4.4 階段 D：離線用量回報與防重放核銷 (Usage Report & Offline Verification)
1.  **背景用量回送**：Provider 內置 SDK 在運行完成或定期批次，將累計已消費的 Macaroon Token 原始 sequence，及用戶簽署的離線微型收據，發送給 Gateway 後端。
2.  **多退少補與防雙花 (Settled Check)**：Gateway 收到後：
    *   計算實際字元消耗金額
    *   釋放該 Macaroon 剩餘的「圈存鎖定 Available-Lock」
    *   在 Redis 完成結帳：**用戶餘額扣除實際消耗，Provider 餘額增加對應收入**。
3.  **防重放機制**：將該 Macaroon Nonce 在 Redis 及快取中標記為 `Settled`，永久封存防止雙花。

---

## 5. 核心系統資金流 (Fund flow)

系統包含多種微支付資金流入與結算渠道：

```
[使用者錢包]──(跨鏈 CCTP / Burn)──>[來源鏈 (Arb)]──(監聽)──>[Solver 快速墊付]──(Base 鏈)──>[Settlement合約(託管)] ──> [平台記帳Redis]──>[Provider錢包(出金)]
```

### 5.1 階段 A-1：跨鏈入金 (Fast Solver Intent Mode)
為了降低跨鏈資金到位所需的長時間等待：
1.  **用戶燒毀**：用戶手動調用來源鏈 (如 Arbitrum) 的 `CCTP` 燒毀 USDC。並生成一個「跨鏈解鎖意圖 (Cross-Chain Intent)」。
2.  **求解器監聽與代墊**：守候在 Base 目標鏈的 **Solver Bot** 特快監聽到此 `Burn` 事件，在 10 秒鐘（區塊最終確認）內，利用 Solver 自有的資金池，**先行將等額（扣除微小 Spread 費用）的 USDC 代墊入**目標鏈 Base 的 `Settlement Contract` 池中。
3.  **極速入帳**：合約確認結算並觸發 `Deposit` 事件，Gateway 的 websocket 監聽到事件並秒級更新 Redis DB。用戶無感地在一分鐘內完成資金解鎖。
4.  **資金歸還**：在 15 分鐘後，官方 CCTP 將真實資產運抵 Base 鏈，合約解鎖將真實 USDC 償還給 Solver，完成套利。

### 5.2 階段 A-2：同鏈入金 (EIP-2612 Gasless Permit Mode)
調用本鏈存儲時：
1.  **用戶簽署**：用戶本地簽署 EIP-2612 的 `Permit`（授權授信，無需支付 Gas 手續費）。
2.  **中繼提交**：Biconomy Bundler 將此 `Permit` 打包提交至 Base `Settlement Contract`。
3.  **資金劃轉與入帳**：合約扣除代幣，發送 Deposit 事件，Gateway 立刻將 Redis 計帳板塊對應餘額更變。

### 5.3 階段 B-1：微支付消費 (固定價格)
*   對於固定單次扣除：Gateway 直接在 Redis 中執行扣減。並同步加入 Provider 暫記可用收入。

### 5.4 階段 B-2：微支付消費 (浮動計價與圈存)
*   對於不知道實際 Token 消耗的 AI 對話：Gateway 率先圈存（Lock）最大保證金限制。當供應商 SDK 上報核銷實際用量（詳見階段 D）後，釋放多數未使用的圈存。

### 5.5 階段 C：供應商出金 (Batch Settlement Proof Withdrawal)
1.  **出金請求**：Provider 定期或通過 SDK 呼叫 `/api/provider/withdraw`。
2.  **平台簽發出金證明 (WithdrawProof)**：Gateway 校對 Redis 的待提領實時累計金額，無誤後，**利用 Gateway 專屬的冷熱私鑰，在鏈下簽署一份高度安全的 `WithdrawProof`**。
3.  **合約交割**：Provider 拿到出金 Proof 與 Signature 後，呼叫 Base 鏈上 `Settlement Contract` 的 `providerWithdraw(Proof, Signature)`。合約驗證簽名一致，直接從託管池將 USDC 打入 Provider 本地錢包。

---

## 6. 錢包與代付技術 (Privy + ERC-4337 Biconomy)

為了打造面向終端用戶與自主 Agent (Bot) 的零門檻體驗，前端進行了精準的智能合約錢包功能適配：

1.  **Privy 嵌入式社交創建**：用戶點擊登入時，無需擁有 MetaMask。Privy 在後台通過 EIP-1193 派生不暴露私鑰的 Embedded Wallet。
2.  **ERC-4337 智能賬戶轉換**：結合 Biconomy SDK，將常規 EOA 賬戶封裝為 Safe 智能卡片賬戶。
3.  **無感 Gas 交互 (Biconomy Paymaster)**：當前端檢出用戶擁有的 Native GasToken（ETH）少於 0.001 ETH 時，自動引導所有入金和合約操作，將 `UserOperation` 打包送往 **Biconomy 贊助中繼器**。

```typescript
// 智能合約無感 Gas 的 UserOp 提交示意
const executeGaslessDeposit = async (amount: string) => {
  const userOp = await biconomySmartAccount.buildUserOp({
    target: VAULT_ADDRESS,
    data: encodeFunctionData({
      abi: VAULT_ABI,
      functionName: 'deposit',
      args: [parseUnits(amount, 6)]
    })
  });
  
  // 獲取 Paymaster signature 贊助手續費
  const paymasterAndDataResponse = await biconomyPaymaster.getPaymasterAndData(userOp);
  userOp.paymasterAndData = paymasterAndDataResponse.paymasterAndData;
  
  // 送出交易
  const userOpResponse = await biconomySmartAccount.sendUserOp(userOp);
  const rx = await userOpResponse.wait();
  return rx.transactionHash;
};
```

---

## 7. 爭議與退款裁決中心 (Dispute Engine)

為了預防 Provider 拿了圈存 USDC 卻無回應、或者提供低劣不可用 AI 資料的欺詐行為：

1.  **爭議發起條件**：當 Macaroon 被標記為 `SETTLED` 一天內，用戶可在前端點擊「爭議中心 (Dispute Center)」按鈕。
2.  **證據哈希上鏈 (Evidence Hash Commit)**：為保護隱私並提供抗篡改性，前端讀取本地對話的 json，計算該证据 JSON 的 **SHA256 哈希值**。並呼叫爭議合約的 `openDispute(macaroonId, evidenceHash)`。
3.  **鎖定與自動裁決倒計時**：合約發起爭議，凍結此筆待提領資金，並啟動 24 小時證據填寫期。
4.  **Solver/平台中介介入**：若供應商在 24 小時內未回覆或平台仲裁者證實扣費異常，則自動解鎖退款。若確實是客戶惡搞，則釋放資金並對用戶帳戶信譽進行扣除（Slash 懲罰）。

---

## 8. API 串接與 WebSocket 即時推送事件

前端日誌控制台（`diagnostic screen`）精準映射了以下 10 個核心實時事件：

```typescript
export type WSEventType =
  | 'balance_updated'               // 用戶 Redis 餘額即時扣減/增加
  | 'macaroon_settled'              // Provider 上報成功，核銷鎖定
  | 'macaroon_expired'              // 超過過期時間，圈存資金自動安全解鎖
  | 'tx_confirmed'                  // 區塊鏈底層 node 確認入金成功
  | 'provider_status_changed'       // API 供應商 endpoint 在線/離線狀態更動
  | 'dispute_opened'                // 爭議正式開啟，凍結資金
  | 'dispute_evidence_submitted'    // 當防雙方提交 SHA-256 證據
  | 'dispute_resolved'              // 爭議仲裁，向用戶發放退償
  | 'dispute_auto_resolved'         // 爭議超時，保險庫自動賠償
  | 'solver_intent_fulfilled';      // Solver 完成代墊，跨鏈通道打通
```

---

## 9. 安全性設計與資料保護規範

1.  **零明文私鑰落地**：X25519 的解密私鑰、ECDSA 的出金私鑰由特定各方（Provider 本地 / 平台隔離 Cold KMS）自主保存，絕對不暴露在瀏覽器內存或 localStorage 中。
2.  **防雙花二次驗證**：Macaroon Token 中封裝有特定的過期時間戳（ExpiresAt），過期後即使直接直連發送，Provider 本地 SDK 會因本地時間偏移而直接拒收，防止離線 Token 被非法二次重放。
3.  **哈希證據隱私保護**：所有涉及機密的 AI 輸入輸出記錄不直接公開上鏈，僅在爭議時將 JSON Hash 上鏈，必要時才向加密通道發送，極致保護隱私。

---

*文件版本: v1.20 | 核心架構師: X402 前端工程專家小組 | 最後更新: 2026-05-29*
