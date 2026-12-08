'use client'
import { t } from '@/libs/i18n'

/**
 * 需要帳戶的頁面（使用者／Provider dashboard）在卡片上方顯示的錢包狀態提示。
 * 已連線且一切正常時不顯示任何內容。
 * 沒連線時，這是整頁唯一的「連接錢包」入口（按鈕樣式）；頁面內的卡片與操作區只說「連接後會顯示…」，不再各放一個按鈕。
 */
import Notice, { TextButton } from '@/js/components/status/Notice'
import { dataText, walletText } from '@/lang/app'
import { chainDisplayName } from '@/libs/chains'
import type { ActiveWalletState } from '@/libs/hooks/useActiveWallet'

export default function WalletNotice({ wallet }: { wallet: ActiveWalletState }) {
  switch (wallet.status) {
    case 'loading':
      return null

    case 'unavailable':
      return (
        <Notice tone="warning" title={walletText.unavailable}>
          <p>{wallet.unavailableReason}</p>
        </Notice>
      )

    case 'disconnected':
      return (
        <Notice
          tone="info"
          action={
            <button type="button" className="btn-primary btn-sm" onClick={() => wallet.login()} disabled={wallet.isLoginPending}>
              {wallet.isLoginPending ? walletText.connecting : walletText.connect}
            </button>
          }
        >
          <p>{dataText.connectPrompt}</p>
          {wallet.loginError && <p className="text-red-700">{wallet.loginError}</p>}
        </Notice>
      )

    case 'no-wallet':
      return (
        <Notice
          tone="info"
          action={
            <button type="button" className="btn-primary btn-sm" onClick={wallet.connectWallet} disabled={wallet.isLoginPending}>
              {walletText.connectAWallet}
            </button>
          }
        >
          <p>{walletText.needsWallet}</p>
        </Notice>
      )

    case 'connected': {
      const notices = []
      if (wallet.accountKind === 'contract') {
        notices.push(
          <Notice key="contract" tone="warning">
            <p>{walletText.contractWallet}</p>
          </Notice>
        )
      }
      if (!wallet.isCorrectChain && wallet.expectedChainId !== null) {
        const expected = chainDisplayName(wallet.expectedChainId)
        notices.push(
          <Notice
            key="chain"
            tone="warning"
            action={
              <TextButton onClick={() => void wallet.switchChain()} disabled={wallet.switchState.state === 'pending'}>
                {wallet.switchState.state === 'pending' ? walletText.switching : walletText.switchTo(expected)}
              </TextButton>
            }
          >
            <p>
              {walletText.walletOn(chainDisplayName(wallet.chainId))}{t("；")}{walletText.expectedNetwork(expected)}{t("。以下顯示的仍是此地址在 {0} 上的資料。", expected)}</p>
            {wallet.switchState.state === 'rejected' && <p>{walletText.switchRejected}</p>}
            {wallet.switchState.state === 'unsupported' && (
              <p>{walletText.switchUnsupported(wallet.expectedChainId)}</p>
            )}
            {wallet.switchState.state === 'error' && (
              <p>
                {walletText.switchFailed}{t("：")}{wallet.switchState.message}
              </p>
            )}
          </Notice>
        )
      }
      return notices.length > 0 ? <>{notices}</> : null
    }
  }
}
