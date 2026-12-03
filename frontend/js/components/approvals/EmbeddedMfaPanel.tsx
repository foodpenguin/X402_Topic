'use client'
import { t } from '@/libs/i18n'

/**
 * Email 錢包（Privy 內嵌）核准付款的二次確認：要求已註冊任何一種 MFA（usePrivy().user.mfaMethods 非空；可用方式由 Privy 後台決定）。
 * 沒註冊才顯示註冊按鈕（useMfaEnrollment().showMfaEnrollmentModal）。MFA 在 Privy 的 iframe 強制，這個網站的程式無法略過。
 * 只在目前的錢包是 Privy 內嵌錢包時渲染（這時 PrivyProvider 一定存在）。
 * 「核准後自動登出 Privy」沒存過偏好時：電腦預設開啟、手機主畫面的 App 預設關閉（autoLogoutDefault）。
 */
import { useEffect } from 'react'
import { useMfaEnrollment, usePrivy } from '@privy-io/react-auth'
import { Fingerprint } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { hasMfa } from '@/libs/agent-approval-wallet'

export default function EmbeddedMfaPanel({
  onChange,
  autoLogout,
  onAutoLogoutChange,
  disabled,
}: {
  onChange: (enrolled: boolean) => void
  autoLogout: boolean
  onAutoLogoutChange: (value: boolean) => void
  disabled: boolean
}) {
  const { user, ready } = usePrivy()
  const { showMfaEnrollmentModal } = useMfaEnrollment()
  const enrolled = hasMfa(user?.mfaMethods)
  useEffect(() => onChange(enrolled), [enrolled, onChange])

  return (
    <div className="space-y-3">
      {enrolled ? (
        <Notice tone="info" title={t("Email 錢包：簽名時需要二次確認")} />
      ) : (
        <Notice
          tone="warning"
          title={t("Email 錢包要先註冊二次確認才能核准")}
          action={
            <button type="button" className="btn-primary btn-sm" onClick={showMfaEnrollmentModal} disabled={!ready || disabled}>
              <Fingerprint size={14} aria-hidden />
              {t("註冊二次確認")}
            </button>
          }
        >
          <p>{t("沒有二次確認，瀏覽器內的程式可能直接點下確認。")}</p>
        </Notice>
      )}
      <p className="text-xs text-text-muted">{t("同一台裝置驗證後 15 分鐘內免再驗證，建議用手機或外部錢包核准。")}</p>
      <label className="flex items-start gap-2 text-sm text-text-secondary">
        <input type="checkbox" className="mt-1" checked={autoLogout} disabled={disabled} onChange={(event) => onAutoLogoutChange(event.target.checked)} />
        <span>{t("核准後自動登出 Privy（電腦上建議開啟）")}</span>
      </label>
    </div>
  )
}
