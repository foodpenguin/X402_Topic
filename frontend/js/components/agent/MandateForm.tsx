'use client'
import { t } from '@/libs/i18n'

/**
 * 建立支出委託的表單：單張上限、總額、期限（預設值保守：總額 5 USDC、單張 1 USDC、7 天）。
 * 生效時間 = 簽名當下，登記截止 = 簽名後 1 小時（由流程在簽名前以伺服器時間換算）。
 * 只做格式檢查；金額與時間送出前還會在流程內核對代理服務回傳的候選委託。
 */
import { useState, type FormEvent } from 'react'
import { buildMandateRequest, CREDENTIAL_HOLD_HOURS, MANDATE_DEFAULTS, mandateFormProblemMessage, type MandateFormInput } from '@/libs/mandate'

export default function MandateForm({ disabled, busy, onSubmit }: { disabled: boolean; busy: boolean; onSubmit: (input: MandateFormInput) => void }) {
  const [maxPerLockUsdc, setMaxPerLock] = useState<string>(MANDATE_DEFAULTS.maxPerLockUsdc)
  const [totalCapUsdc, setTotalCap] = useState<string>(MANDATE_DEFAULTS.totalCapUsdc)
  const [validDays, setValidDays] = useState(String(MANDATE_DEFAULTS.validDays))
  const [error, setError] = useState<string | null>(null)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled || busy) return
    const input = { maxPerLockUsdc, totalCapUsdc, validDays }
    // 這裡只看格式（時間用本機時鐘即可）；實際的時間在流程內以伺服器時間換算
    const check = buildMandateRequest(input, Math.floor(Date.now() / 1000))
    if (!check.ok) {
      setError(mandateFormProblemMessage(check.problem))
      return
    }
    setError(null)
    onSubmit(input)
  }

  return (
    <form className="space-y-3" onSubmit={submit} aria-label={t("建立委託")}>
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="mandate-total" className="label mb-1 block">
            {t("總額（USDC）")}
          </label>
          <input id="mandate-total" className="input" inputMode="decimal" autoComplete="off" value={totalCapUsdc} disabled={disabled || busy} onChange={(e) => setTotalCap(e.target.value)} />
        </div>
        <div>
          <label htmlFor="mandate-per-lock" className="label mb-1 block">
            {t("單張上限（USDC）")}
          </label>
          <input id="mandate-per-lock" className="input" inputMode="decimal" autoComplete="off" value={maxPerLockUsdc} disabled={disabled || busy} onChange={(e) => setMaxPerLock(e.target.value)} />
        </div>
        <div>
          <label htmlFor="mandate-days" className="label mb-1 block">
            {t("期限（天）")}
          </label>
          <input id="mandate-days" className="input" inputMode="numeric" autoComplete="off" value={validDays} disabled={disabled || busy} onChange={(e) => setValidDays(e.target.value)} />
        </div>
      </div>
      <p className="text-xs text-text-muted">{t("每張憑證到結算期限（約 {0} 小時）前都占用額度，回報 0 也一樣。", CREDENTIAL_HOLD_HOURS)}</p>
      {error && (
        <p role="alert" className="text-sm text-red-800">
          {error}
        </p>
      )}
      <button type="submit" className="btn-primary btn-sm" disabled={disabled || busy} aria-busy={busy ? 'true' : undefined}>
        {busy ? t("處理中…") : t("建立並簽名")}
      </button>
    </form>
  )
}
