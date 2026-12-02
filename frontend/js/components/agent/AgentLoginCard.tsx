'use client'
import { t } from '@/libs/i18n'

/**
 * 代理服務的登入卡片（SIWE，規劃 6.2）：登入狀態、登入／登出。
 * 登入只簽一則文字訊息（EIP-4361），不授權付款；權杖只存在這個分頁的記憶體。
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
      <p>{t("這個網站沒有設定代理服務網址。")}</p>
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
            <button type="button" className="btn-secondary btn-sm" onClick={() => void svc.logout()}>
              <LogOut size={14} aria-hidden />
              {t("登出")}
            </button>
          </>
        ) : (
          <>
            <p className="text-sm text-text-secondary">{t("簽一則登入訊息即可，不授權付款、不花 gas。")}</p>
            {svc.staleReason === 'expired' && (
              <Notice tone="info">
                <p>{t("登入已到期，請重新登入。")}</p>
              </Notice>
            )}
            {svc.staleReason === 'wallet-changed' && (
              <Notice tone="info">
                <p>{t("錢包已更換，請重新登入。")}</p>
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
            </div>
          </>
        )}
      </div>
    </section>
  )
}
