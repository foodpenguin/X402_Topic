import { t, lazy } from '@/libs/i18n'
/**
 * 主控台入口（選擇身分）文案。身分只決定主控台先顯示哪一組選單；資料權限由錢包簽名決定
 * （讀取端點依 D18 公開，結算證據由 AuthQuery 簽名保護），不能把這一頁說成權限控管。
 */
export const entryText = lazy(() => ({
  kicker: t("SELECT PLAYER · 選擇身分"),
  title: t("你要用哪個身分進入？"),
  body: t("身分只決定主控台先顯示哪些功能，之後可以隨時切換。能看到哪些資料，由錢包簽名決定。"),
  ready: 'READY',
  roles: {
    user: {
      tag: 'PLAYER 1',
      name: t("使用者"),
      body: t("預存 USDC，簽發有上限的支付憑證給 AI 代理使用。"),
      features: [t("入金與出金"), t("支付憑證與用量"), t("支付爭議、鏈上退出")],
    },
    provider: {
      tag: 'PLAYER 2',
      name: t("供應商"),
      body: t("質押上架，回報用量，保存結算證據並在必要時自行上鏈。"),
      features: [t("註冊與質押"), t("收益總覽"), t("結算證據備份")],
    },
    ops: {
      tag: t("LOCKED · 未開放"),
      name: t("營運管理"),
      body: t("需要後端提供錢包簽名的管理者驗證後才開放。"),
      features: [t("結算批次"), t("對帳與同步狀態")],
    },
  },
  connect: {
    step: 'STEP 02',
    title: t("連接錢包"),
    open: t("連接錢包"),
    wallet: t("錢包登入"),
    email: t("Email 登入"),
    connected: t("已連接"),
    pickFirst: t("先選擇上方的身分。"),
    userHint: t("連接後即可入金、簽發支付憑證。"),
    providerHint: t("進入後可在「註冊與質押」查看此地址的註冊狀態。"),
    ready: t("可以進入主控台了。"),
    unavailable: t("此環境尚未設定錢包登入，仍可先瀏覽公開資料。"),
  },
  start: t("進入主控台"),
  skip: t("略過，先瀏覽公開資料"),
  footnote: t("測試網 · 請勿存入真實資產"),
}))
