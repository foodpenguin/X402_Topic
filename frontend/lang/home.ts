import { t, lazy } from '@/libs/i18n'
/**
 * 首頁文案。寫給第一次來的訪客：每一段都要回答讀者會問的問題（這是什麼、對我有什麼好處、怎麼運作、
 * 有什麼限制），不放讀者無法判讀的數字（測試數、版本、量測結果；那些在 /docs/about）。
 * 內容須與 Backend/docs/Protocol_Spec_v3.md 及程式行為一致。
 */
export const homeText = lazy(() => ({
  hero: {
    kicker: 'BASE SEPOLIA TESTNET',
    title: t("為 AI 代理設計的 USDC 微支付"),
    titleLead: t("為 AI 代理設計的"),
    titleMark: t("USDC 微支付"),
    body: t("預存 USDC、簽一張有上限的支付憑證，就能直接呼叫 API；用量逐筆上鏈結算，Gateway 停擺時資金仍可取回。"),
    primary: t("進入主控台"),
    secondary: t("閱讀文件"),
  },
  benefits: {
    title: t("為什麼不每次都轉帳"),
    items: [
      { title: t("呼叫不必等上鏈"), body: t("簽一次憑證就能連續呼叫。供應商當場驗證憑證，不必每次等區塊確認。") },
      { title: t("只付實際用量"), body: t("憑證只是上限。結算時依實際用量扣款，沒用到的額度會釋放回你的餘額。") },
      { title: t("錢放在鏈上，停擺也拿得回來"), body: t("款項存在鏈上的 Vault 合約，Gateway 不能單獨扣你的款；Gateway 停擺時，你可以自己向合約取回。") },
    ],
  },
  steps: {
    title: t("一筆微支付，四個關卡"),
    note: t("每一關的小框是同一個範例：上限 3 USDC 的憑證，實際用了 2.875 USDC。"),
    items: [
      { title: t("入金"), body: t("USDC 存入鏈上 Vault，可同鏈或跨鏈。"), tag: 'INSERT COIN', code: t("存入 10 USDC") },
      { title: t("取得憑證"), body: t("簽一張有上限與期限的授權，Gateway 附署保留額度。"), tag: 'TICKET ISSUED', code: t("上限 3 USDC · 1 小時") },
      { title: t("直接呼叫"), body: t("供應商離線驗證憑證後提供服務。"), tag: 'VERIFIED OFFLINE', code: t("用了 2.875 USDC") },
      { title: t("逐筆結算"), body: t("依實際用量扣款，每小時逐筆上鏈。"), tag: 'SETTLED', code: t("扣 2.875，釋放 0.125") },
    ],
  },
  machine: {
    title: 'CREDENTIAL MACHINE',
    demo: t("DEMO · 示意"),
    ticketNo: 'NO. 5F0C3E2A',
    payTo: t("付給 0x0000…0000（範例）"),
    amount: '2.875',
    cap: '/ 3 USDC',
    stamp: 'SETTLED',
    coin: t("投幣試試"),
    caption: t("示意畫面：一張憑證從簽發、使用到結算。數字為範例，不是即時資料。"),
  },
  audiences: {
    title: t("給誰使用"),
    items: [
      { title: t("使用 API 的人與 AI 代理"), body: t("入金後簽憑證付款；也可以把 Claude 接上來，在你核准或設定的額度內付費呼叫。"), href: '/docs/guide', cta: t("看使用者教學") },
      { title: t("API 供應商"), body: t("質押就能上架，不需審核。付款中介層替你驗證憑證、計費並自動結算。"), href: '/docs/provider', cta: t("看供應商說明") },
      { title: t("先看看再決定"), body: t("不用連錢包，輸入任一地址就能看餘額、憑證與鏈上活動。"), href: '/dashboard', cta: t("唯讀查看") },
    ],
  },
  trust: {
    title: t("目前狀態與限制"),
    body: t("研究計畫的測試網部署。"),
    limits: [
      t("這是測試網，請勿存入有價值的資產"),
      t("合約由單一管理者控制，測試網沒有 timelock（延遲生效機制）"),
      t("尚未經第三方安全稽核"),
      t("跨鏈入金依賴 Circle，Email 登入依賴 Privy"),
    ],
    link: t("查看測試與已知風險"),
  },
  cta: {
    title: t("用測試網 USDC 試用"),
    body: t("連接錢包、入金，再到主控台查看每一筆的狀態。"),
    primary: t("開始入金"),
    secondary: t("供應商目錄"),
  },
}))
