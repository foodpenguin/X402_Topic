/**
 * 首頁文案。依據：AGENTS.md（產品定位與三項原則）、Backend/docs/Protocol_Spec_v3.md、
 * Backend/docs/Evaluation_Report.md（2026-10 的本機與 Base Sepolia 量測）、IMPLEMENTATION_PROGRESS.md。
 * 修改數字時請一併核對來源文件；不要放沒有量測依據的數字。
 */
export const homeText = {
  hero: {
    eyebrow: 'Base Sepolia 測試網 · 協議 v3',
    title: '為 AI 代理設計的 USDC 微支付',
    body:
      '預存 USDC、簽一張有上限與期限的支付憑證，就能直接呼叫 API。供應商不需連線 Gateway 即可驗證，' +
      '用量每小時逐筆上鏈結算；Gateway 停止服務時，資金仍能依協議取回。',
    primary: '開啟帳戶總覽',
    secondary: '閱讀文件',
  },
  live: {
    title: '目前部署',
    caption: '即時取自 Gateway',
    fallback: '無法連線至 Gateway，以下為協議規格中的參數。',
  },
  metrics: [
    { value: '15 ms', label: '取得憑證後每次呼叫', note: '中位數，Base Sepolia' },
    { value: '33 秒', label: '跨鏈入金到 Vault', note: 'Solver 墊付中位數，Sepolia → Base' },
    { value: '30 / 30', label: '三方對帳無差異', note: '測試網連續運轉 14 小時' },
    { value: '295', label: '合約測試', note: '另有 119 項真實環境整合測試' },
  ],
  metricsSource: '數據取自專案評估報告與實作紀錄（2026-10）；樣本數小，適合判斷量級。',
  steps: {
    title: '一筆微支付如何完成',
    items: [
      { title: '入金', body: 'USDC 存入鏈上的 Vault。可在同一條鏈存入，或從 Ethereum Sepolia 經 Circle CCTP 跨鏈存入。' },
      { title: '取得憑證', body: '使用者簽署圈存授權（供應商、上限、期限），Gateway 附署並在帳本上保留這筆額度。' },
      { title: '直接呼叫', body: '代理把憑證交給供應商；供應商離線驗證簽名後提供服務。請求內容不經過 Gateway。' },
      { title: '逐筆結算', body: '供應商回報實際用量，未用完的額度立即釋放；Gateway 每小時把每張憑證逐筆送上鏈。' },
    ],
  },
  pillars: {
    title: '設計原則',
    items: [
      {
        title: '純支付介面',
        body: '協議只處理資金託管、支付憑證與結算，以及支付相關的爭議。服務內容與傳輸方式由雙方自行決定。',
      },
      {
        title: '無須許可加入',
        body: '供應商在鏈上質押即可上架，使用者入金即可消費，不需人工審核或白名單。濫用由質押、簽名與限流約束。',
      },
      {
        title: '不依賴 Gateway 的退路',
        body: 'Gateway 不可用時，供應商可用保存的證據自行上鏈結算，使用者與供應商都能發起 Exit，在挑戰期後取回資金。',
      },
    ],
  },
  audiences: {
    title: '給誰使用',
    items: [
      { title: 'AI 代理開發者', body: '無頭代理參考實作：自動詢價、補充餘額、取得憑證、核對票根，不需要人操作錢包。', href: '/docs' },
      { title: 'API 供應商', body: 'Express 相容的付款中介層：離線驗證憑證、按次計費、保存結算證據並在期限前自動上鏈。', href: '/docs/whitepaper#provider' },
      { title: '營運與財務', body: '帳戶總覽可唯讀檢視任何地址：餘額、每張憑證的結算狀態與鏈上活動。', href: '/dashboard' },
    ],
  },
  trust: {
    title: '目前狀態與限制',
    body: '這是研究計畫的測試網部署，以下是如實的現況：',
    verified: [
      '核心流程、跨鏈入金、Gasless 與 Zap 已在 Base Sepolia 實跑，每次結束時三方對帳無差異',
      '需要真實等待的情境（出金回收、自行結算、圈存釋放、Exit、爭議自動結案）已在測試網驗證',
      '經多輪內部獨立審查，發現的問題都已修正並補上回歸測試',
    ],
    limits: [
      '合約治理為單一管理者、測試網沒有 timelock，管理者可即時升級合約',
      '尚未經第三方安全審計',
      '跨鏈入金依賴 Circle CCTP 與其證明服務',
    ],
    link: '查看安全與審查',
  },
  cta: {
    title: '用測試網 USDC 試一次完整流程',
    body: '連接錢包、跨鏈入金，再到帳戶總覽查看每一筆的狀態。',
    primary: '開始入金',
    secondary: '供應商列表',
  },
}
