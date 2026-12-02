'use client'
import { t } from '@/libs/i18n'

/**
 * 代理服務的登入卡片（SIWE，規劃 6.2）：登入狀態、登入／登出。
 * 登入只簽一則文字訊息（EIP-4361），不授權任何付款，也不花 gas；權杖只存在這個分頁的記憶體，重新整理後要重新登入。
 * 未啟用（沒有設定代理服務的網址）時由呼叫端顯示 AgentDisabledNotice，不渲染這張卡片。
 */
import { KeyRound, LogOut } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { AddressText } from '@/js/components/ui/primitives'
import { walletText } from '@/lang/app'
import { formatDateTime } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'

export function AgentDisabledNotice() {
  return (
    <Notice tone="info" title={t("代理服務未啟用")}>
      <p>{t("這個網站沒有設定代理服務的網址（NEXT_PUBLIC_AGENT_SERVICE_URL），所以這一頁的功能先關閉。其他頁面不受影響。")}</p>
    </Notice>
  )
}

export default function AgentLoginCard({ svc }: { svc: AgentServiceState }) {
  const wallet = useActiveWallet()
  const signedIn = svc.state === 'signed-in' && svc.session
  const walletReady = wallet.status === 'connected'

  return (
    <section className="card" aria-labelledby="agent-login">
      <div className="card-header">
        <h2 id="agent-login" className="card-title">
          {t("登入代理服務")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        {signedIn && svc.session ? (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="font-medium text-ink">{t("已登入")}</span>
              <AddressText address={svc.session.address} />
              <span className="text-xs text-text-muted">{t("登入有效到 {0}", formatDateTime(new Date(svc.session.expiresAtMs)) ?? '—')}</span>
            </div>
            <p className="text-xs text-text-muted">{t("登入權杖只存在這個分頁的記憶體：重新整理或關閉分頁後要重新登入。")}</p>
            <button type="button" className="btn-secondary btn-sm" onClick={() => void svc.logout()}>
              <LogOut size={14} aria-hidden />
              {t("登出")}
            </button>
          </>
        ) : (
          <>
            <p className="text-sm text-text-secondary">
              {t("用目前連線的錢包簽一則登入訊息，證明你是這個地址的擁有者。這只是登入：不授權任何付款，不花 gas，也不會送出任何交易。")}
            </p>
            {svc.staleReason === 'expired' && (
              <Notice tone="info">
                <p>{t("先前的登入已到期，請重新登入。")}</p>
              </Notice>
            )}
            {svc.staleReason === 'wallet-changed' && (
              <Notice tone="info">
                <p>{t("目前連線的錢包與先前登入的帳戶不同，請用目前的錢包重新登入。")}</p>
              </Notice>
            )}
            {wallet.status === 'unavailable' && (
              <Notice tone="warning" title={walletText.unavailable}>
                <p>{wallet.unavailableReason}</p>
              </Notice>
            )}
            {wallet.status === 'connected' && wallet.accountKind === 'contract' && (
              <Notice tone="warning" title={t("不支援合約錢包")}>
                <p>{walletText.contractWallet}</p>
              </Notice>
            )}
            {svc.error && (
              <Notice tone="error" title={t("登入失敗")}>
                <p>{svc.error}</p>
              </Notice>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {walletReady ? (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void svc.login()}
                  disabled={svc.state === 'signing-in' || wallet.accountKind === 'contract'}
                  aria-busy={svc.state === 'signing-in' ? 'true' : undefined}
                >
                  <KeyRound size={16} aria-hidden />
                  {svc.state === 'signing-in' ? t("等待錢包簽名…") : t("用錢包登入")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => (wallet.status === 'no-wallet' ? wallet.connectWallet() : wallet.login())}
                  disabled={wallet.status === 'unavailable' || wallet.status === 'loading' || wallet.isLoginPending}
                >
                  {wallet.isLoginPending ? walletText.connecting : walletText.connect}
                </button>
              )}
              {walletReady && <span className="text-xs text-text-muted">{t("簽名時錢包會顯示登入訊息；一般錢包（EOA）才能登入。")}</span>}
            </div>
          </>
        )}
      </div>
    </section>
  )
}
