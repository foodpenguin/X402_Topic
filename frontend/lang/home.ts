import { t, lazy } from '@/libs/i18n'
/**
 * 首頁文案。依據：AGENTS.md（產品定位與三項原則）、Backend/docs/Protocol_Spec_v3.md、
 * Backend/docs/Evaluation_Report.md（2026-10 的本機與 Base Sepolia 量測）、IMPLEMENTATION_PROGRESS.md。
 * 修改數字時請一併核對來源文件；不要放沒有量測依據的數字。
 */
export const homeText = lazy(() => ({
  hero: {
    eyebrow: t("Base Sepolia 測試網 · 協議 v3"),
    kicker: 'TESTNET · PROTOCOL v3',
    title: t("為 AI 代理設計的 USDC 微支付"),
    titleLead: t("為 AI 代理設計的"),
    titleMark: t("USDC 微支付"),
    body: t("預存 USDC、簽一張有上限的支付憑證，就能直接呼叫 API；用量逐筆上鏈結算，Gateway 停擺時資金仍可取回。"),
    primary: t("進入主控台"),
    secondary: t("閱讀文件"),
  },
  metrics: [
    { value: '15 ms', label: t("取得憑證後每次呼叫"), note: t("中位數，Base Sepolia") },
    { value: t("33 秒"), label: t("跨鏈入金到 Vault"), note: t("Solver 墊付中位數，Sepolia → Base") },
    { value: '30 / 30', label: t("三方對帳無差異"), note: t("測試網連續運轉 14 小時") },
    { value: '317', label: t("合約測試"), note: t("另有 175 項真實環境整合測試") },
  ],
  metricsSource: t("延遲與對帳數據取自專案評估報告（2026-10）；測試數取自 2026-11-02 的 CI。"),
  steps: {
    title: t("一筆微支付，四個關卡"),
    hint: t("往下捲動，卡片會一張張疊上來。"),
    items: [
      { title: t("入金"), body: t("USDC 存入鏈上 Vault，可同鏈或跨鏈。"), tag: 'INSERT COIN', code: 'Vault.deposit' },
      { title: t("取得憑證"), body: t("簽一張有上限與期限的授權，Gateway 附署保留額度。"), tag: 'TICKET ISSUED', code: 'LockAuthorization' },
      { title: t("直接呼叫"), body: t("供應商離線驗證憑證後提供服務。"), tag: 'VERIFIED OFFLINE', code: '15 ms / call' },
      { title: t("逐筆結算"), body: t("依實際用量扣款，每小時逐筆上鏈。"), tag: 'SETTLED', code: 'Vault.postSettlement' },
    ],
  },
  machine: {
    title: 'CREDENTIAL MACHINE',
    demo: t("DEMO · 示意"),
    ticketNo: 'NO. 5F0C3E2A',
    payTo: t("付給 0x1efF…A718"),
    amount: '2.875',
    cap: '/ 3 USDC',
    stamp: 'SETTLED',
    coin: t("投幣試試"),
    caption: t("示意畫面：一張憑證從簽發、使用到結算。數字為範例，不是即時資料。"),
  },
  pillars: {
    title: t("設計原則"),
    items: [
      { title: t("純支付介面"), body: t("只處理託管、憑證、結算與支付爭議。") },
      { title: t("無須許可加入"), body: t("質押即上架，入金即可使用，不需審核；簽發憑證仍需 Gateway 附署。") },
      { title: t("不依賴 Gateway 的退路"), body: t("Gateway 停擺時仍可自行結算或 Exit 取回資金。") },
    ],
  },
  audiences: {
    title: t("給誰使用"),
    items: [
      { title: t("AI 代理開發者"), body: t("無頭代理參考實作，自動取得憑證與付款。"), href: '/docs' },
      { title: t("API 供應商"), body: t("付款中介層：驗證憑證、計費、自動結算。"), href: '/docs/whitepaper#provider' },
      { title: t("營運與財務"), body: t("唯讀檢視任何地址的餘額、憑證與活動。"), href: '/dashboard' },
    ],
  },
  trust: {
    title: t("目前狀態與限制"),
    body: t("研究計畫的測試網部署。"),
    verified: [
      t("核心流程、跨鏈入金、Gasless 與 Zap 已在 Base Sepolia 以腳本與 SDK 實跑"),
      t("出金、自行結算、Exit、爭議曾在 2026-10-05 部署的舊版合約以腳本與 SDK 驗證；2026-11-18 的新部署已重跑出金證明回收與圈存到期釋放"),
      t("內部審查的發現已處理或列為限制"),
    ],
    limits: [t("單一管理者治理，測試網無 timelock"), t("尚未經第三方安全審計"), t("Exit 挑戰釋放與雙簽補償尚未在測試網驗證"), t("跨鏈入金依賴 Circle CCTP"), t("依賴 Privy（Email 錢包）與公開 RPC"), t("本網站的錢包操作尚未以真實錢包完整驗收")],
    link: t("查看安全與審查"),
  },
  cta: {
    title: t("用測試網 USDC 試用"),
    body: t("連接錢包、入金，再到主控台查看每一筆的狀態。網站的錢包流程仍在驗收中，請只使用測試網資產。"),
    primary: t("開始入金"),
    secondary: t("供應商列表"),
  },
}))
