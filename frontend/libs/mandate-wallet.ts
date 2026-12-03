import { t } from '@/libs/i18n'
import { signingBlockMessage, type SigningBlockReason, type SigningGateInput } from '@/libs/agent-approval-wallet'

/**
 * 支出委託與政策的簽名條件（AGENT_MANDATE_PLAN_2026-12 第 7 節第 1 點）。純函式，可直接以 node 測試。
 *
 * 只有外部錢包可以簽委託與政策：Email 錢包（Privy 內嵌）的簽名畫面由本網站的程式控制，
 * 被入侵的主控台可以讓使用者不經確認就簽下委託，所以這兩種簽名在主控台就拒絕（這只對誠實的主控台有效，規劃第 2 節第 3 點）。
 * 其餘條件同待簽付款（沒有釘選部署、環境未就緒、唯讀檢視、沒有連線、合約錢包 D12），
 * 但連錯鏈不擋：送出時才請錢包切到部署鏈，並在那條鏈上確認是 EOA 之後才簽名（useWalletSession）。
 */
export type MandateBlockReason = SigningBlockReason | 'embedded_wallet'

export function mandateBlockReason(input: Omit<SigningGateInput, 'mfaEnrolled'>): MandateBlockReason | null {
  if (!input.hasPin) return 'no_pin'
  if (!input.environmentReady) return 'environment'
  if (input.viewMode === 'watch') return 'read_only'
  if (input.walletStatus === 'loading') return 'wallet_loading'
  if (input.walletStatus === 'unavailable') return 'wallet_unavailable'
  if (input.walletStatus !== 'connected' || input.viewMode !== 'wallet') return 'no_wallet'
  if (input.isEmbedded) return 'embedded_wallet'
  if (input.accountKind === 'contract') return 'contract_wallet'
  // 錢包在部署鏈上時才查得到帳戶型別；在別的鏈上時送出前會切鏈並再確認
  if (input.walletChainId !== null && input.walletChainId === input.expectedChainId && input.accountKind !== 'eoa') return 'kind_unknown'
  return null
}

export function mandateBlockMessage(reason: MandateBlockReason): string {
  if (reason === 'embedded_wallet') return t("Email 錢包不能簽委託與政策，請改用外部錢包（例如 MetaMask）。")
  if (reason === 'no_pin') return t("這個網站沒有釘選部署位址，不能簽委託與政策。")
  return signingBlockMessage(reason)
}
