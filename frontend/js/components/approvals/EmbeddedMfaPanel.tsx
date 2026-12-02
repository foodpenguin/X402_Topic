'use client'
import { t } from '@/libs/i18n'

/**
 * Email 錢包（Privy 內嵌）核准代理付款的二次確認條件（規劃決定 7、第 2.3 節、第 10 節）。
 * 只在目前的錢包是 Privy 內嵌錢包時渲染（這時 PrivyProvider 一定存在，可以安全使用 Privy 的 hook）。
 *
 * - 要求已註冊 passkey 二次確認（MFA）；沒註冊就引導註冊，用 Privy 的 MFA 註冊視窗（useMfaEnrollment().showMfaEnrollmentModal）。
 *   是否已註冊讀自 usePrivy().user.mfaMethods（@privy-io/react-auth 1.99.1）；簡訊與 TOTP 不算數。
 * - MFA 在 Privy 的 iframe 強制，這個網站的程式無法略過；簽名時 Privy 會自己跳出 passkey 驗證。
 * - 揭露：同一台裝置完成 MFA 後 15 分鐘內免再驗證（Privy 的狀態，登出時清除），所以建議用另一台裝置或外部錢包核准，
 *   並提供「核准後自動登出 Privy」（預設開啟）。
 * - passkey 綁定這個網站的網域：測試網域與正式網域的 passkey 不能共用。
 */
import { useEffect } from 'react'
import { useMfaEnrollment, usePrivy } from '@privy-io/react-auth'
import { Fingerprint } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { hasPasskeyMfa } from '@/libs/agent-approval-wallet'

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
  const enrolled = hasPasskeyMfa(user?.mfaMethods)
  useEffect(() => onChange(enrolled), [enrolled, onChange])

  return (
    <div className="space-y-3">
      {enrolled ? (
        <Notice tone="info" title={t("Email 錢包：已註冊 passkey 二次確認")}>
          <p>{t("簽名時 Privy 會要求你用 passkey 驗證。這個驗證在 Privy 的頁面內進行，這個網站的程式無法略過。")}</p>
        </Notice>
      ) : (
        <Notice
          tone="warning"
          title={t("Email 錢包要先註冊 passkey 才能核准")}
          action={
            <button type="button" className="btn-primary btn-sm" onClick={showMfaEnrollmentModal} disabled={!ready || disabled}>
              <Fingerprint size={14} aria-hidden />
              {t("註冊 passkey")}
            </button>
          }
        >
          <p>{t("沒有二次確認時，同一個瀏覽器裡的自動化程式（例如瀏覽器代理）可能直接點下 Privy 頁面內的確認鈕。passkey 由作業系統的驗證器處理，需要你本人在場。")}</p>
          <p className="text-xs">{t("passkey 綁定這個網站的網域：測試網域與正式網域的 passkey 不能共用。")}</p>
        </Notice>
      )}
      <Notice tone="info" title={t("Email 錢包的限制")}>
        <ul className="list-disc space-y-1 pl-5">
          <li>{t("同一台裝置完成二次確認後的 15 分鐘內，Privy 不會再要求驗證。這段時間內，同一個瀏覽器裡能操作畫面的程式仍可能代你點下確認。")}</li>
          <li>{t("建議在另一台裝置（例如手機）或用外部錢包核准。")}</li>
          <li>{t("Email 帳號被盜，等於錢包被盜。")}</li>
        </ul>
      </Notice>
      <label className="flex items-start gap-2 text-sm text-text-secondary">
        <input type="checkbox" className="mt-1" checked={autoLogout} disabled={disabled} onChange={(event) => onAutoLogoutChange(event.target.checked)} />
        <span>
          {t("核准後自動登出 Privy（建議）：最後一個簽名完成就登出，清掉 15 分鐘免再驗證的狀態；代價是下次要重新登入。")}
        </span>
      </label>
    </div>
  )
}
