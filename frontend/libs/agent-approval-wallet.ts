import { t } from '@/libs/i18n'

/**
 * 待簽付款的錢包條件（AGENT_APPROVAL_PLAN_2026-12 第 2.3、7 節第 8 點）。純函式，可直接以 node 測試。
 *
 *   - 只有「用自己的錢包」才能簽：唯讀檢視（?address=）、沒有連線、合約錢包（D12）、連在別的鏈上、沒有釘選的部署位址都不能簽。
 *   - Email 錢包（Privy 內嵌）必須已註冊二次確認（MFA）才能核准：沒有 MFA 時 Privy 簽名不要求任何驗證，同一個瀏覽器裡的自動化
 *     可能直接點下 Privy 頁面內的確認鈕。沒註冊就引導註冊（Privy 的 MFA 註冊視窗）。
 *     只檢查「有沒有註冊任何 MFA」：可以使用哪些驗證方式由 Privy 後台的 MFA 設定決定，使用哪一種由使用者決定。
 *     主控台拿不到「這次簽名通過了 MFA」的證明（MFA 在 Privy 的 iframe 強制），所以這裡只是前置條件與引導，不是強制點。
 *   - 同一台裝置完成 MFA 後 15 分鐘內免再驗證（Privy 的狀態，登出時清除）：揭露，並提供「核准後自動登出 Privy」。
 */

export type SigningBlockReason =
  | 'no_pin'
  | 'environment'
  | 'read_only'
  | 'wallet_loading'
  | 'wallet_unavailable'
  | 'no_wallet'
  | 'contract_wallet'
  | 'kind_unknown'
  | 'wrong_chain'
  | 'mfa_required'

export interface SigningGateInput {
  /** 建置時是否釘選了部署位址（沒有就沒有獨立於 Gateway 的 Vault 位址可以核對） */
  hasPin: boolean
  /** Gateway 的環境是 ready（部署資訊一致、Indexer 狀態可用） */
  environmentReady: boolean
  /** 正在檢視的是自己的錢包（不是 ?address= 的唯讀檢視） */
  viewMode: 'wallet' | 'watch' | 'none'
  walletStatus: 'unavailable' | 'loading' | 'disconnected' | 'no-wallet' | 'connected'
  accountKind: 'eoa' | 'contract' | 'unknown'
  isEmbedded: boolean
  walletChainId: number | null
  expectedChainId: number | null
  /** 使用者的 Privy 帳戶有沒有註冊任何 MFA（只在 isEmbedded 時使用） */
  mfaEnrolled: boolean
}

/** 是否已註冊任何 MFA（usePrivy().user.mfaMethods；可用的方法由 Privy 後台決定） */
export function hasMfa(mfaMethods: readonly string[] | null | undefined): boolean {
  return Array.isArray(mfaMethods) && mfaMethods.length > 0
}

/** 第一個擋下簽名的原因；可以簽名時回傳 null。順序即畫面上提示的優先順序。 */
export function signingBlockReason(input: SigningGateInput): SigningBlockReason | null {
  if (!input.hasPin) return 'no_pin'
  if (!input.environmentReady) return 'environment'
  if (input.viewMode === 'watch') return 'read_only'
  if (input.walletStatus === 'loading') return 'wallet_loading'
  if (input.walletStatus === 'unavailable') return 'wallet_unavailable'
  if (input.walletStatus !== 'connected' || input.viewMode !== 'wallet') return 'no_wallet'
  if (input.accountKind === 'contract') return 'contract_wallet'
  if (input.expectedChainId === null || input.walletChainId !== input.expectedChainId) return 'wrong_chain'
  // 內嵌錢包必為 EOA；外部錢包要確認過不是合約錢包（查不到的 unknown 不放行，FP-10）
  if (!input.isEmbedded && input.accountKind !== 'eoa') return 'kind_unknown'
  if (input.isEmbedded && !input.mfaEnrolled) return 'mfa_required'
  return null
}

export function signingBlockMessage(reason: SigningBlockReason): string {
  switch (reason) {
    case 'no_pin':
      return t("這個網站沒有釘選部署位址（NEXT_PUBLIC_DEPLOYMENT），主控台沒有獨立於 Gateway 的 Vault 位址可以核對，所以不能簽代理付款。")
    case 'environment':
      return t("Gateway 的環境還沒就緒（停機、設定或部署不符），不能簽名。")
    case 'read_only':
      return t("唯讀檢視中，不能簽名。請結束唯讀檢視，改用自己的錢包。")
    case 'wallet_loading':
      return t("正在確認錢包狀態…")
    case 'wallet_unavailable':
      return t("登入功能目前無法使用，不能簽名。")
    case 'no_wallet':
      return t("請先連接錢包。")
    case 'contract_wallet':
      return t("目前的錢包是合約錢包。本階段只支援一般錢包（EOA），不支援合約錢包簽名。")
    case 'kind_unknown':
      return t("還在確認錢包是不是一般錢包（EOA）。確認之前不能簽名；若一直停在這裡，請重新整理或檢查錢包的網路連線。")
    case 'wrong_chain':
      return t("錢包連在別的網路上。切換到部署的網路之後才能簽名。")
    case 'mfa_required':
      return t("Email 錢包核准代理付款前，必須先註冊二次確認：沒有它，同一個瀏覽器裡的自動化程式可能直接點下確認鈕。")
  }
}
