'use client'
import { t } from '@/libs/i18n'

/**
 * 商家資料的輸入欄位（名稱、說明、參考單價、計價說明、官網）。純表單：驗證規則在 libs/provider-profile.ts，
 * 與後端相同；送出前由 normalizeProfileForm 修剪前後空白（後端不修剪，不合規就拒絕）。
 * 錯誤顯示在欄位旁：欄位有內容或離開過才顯示（空白的必填欄位不在一打開表單就整片報錯）。
 * 內容是公開的：會顯示在供應商目錄，由錢包簽名，Gateway 不改寫、也不審核。
 */
import { useState } from 'react'
import AmountField from '@/js/components/tx/AmountField'
import {
  FORM_KEY_OF_PATH,
  PROFILE_LIMITS,
  codePointLength,
  profileProblemMessage,
  type ProfileFormErrors,
  type ProfileFormKey,
  type ProfileFormValues,
  type ProfileProblem,
} from '@/libs/provider-profile'

export default function ProviderProfileForm({
  idPrefix,
  values,
  onChange,
  errors,
  serverProblem = null,
  disabled = false,
}: {
  idPrefix: string
  values: ProfileFormValues
  onChange: (values: ProfileFormValues) => void
  errors: ProfileFormErrors
  /** Gateway 拒絕時回報的欄位問題（本機驗證通過但 Gateway 不接受時才會出現） */
  serverProblem?: ProfileProblem | null
  disabled?: boolean
}) {
  const [touched, setTouched] = useState<Partial<Record<ProfileFormKey, boolean>>>({})
  const set = (key: ProfileFormKey, value: string) => onChange({ ...values, [key]: value })
  const touch = (key: ProfileFormKey) => setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }))

  const serverKey = serverProblem ? FORM_KEY_OF_PATH[serverProblem.path] : undefined
  const problemOf = (key: ProfileFormKey): string | null => {
    const local = errors[key]
    if (local && (touched[key] || values[key].trim() !== '')) return profileProblemMessage(local)
    if (!local && serverProblem && serverKey === key) return profileProblemMessage(serverProblem)
    return null
  }
  const invalid = (key: ProfileFormKey) => (problemOf(key) ? true : undefined)
  const errorId = (key: ProfileFormKey) => `${idPrefix}-${key}-error`
  const counter = (text: string, max: number) => {
    const n = codePointLength(text.trim())
    return (
      <span className={`text-xs tabular-nums ${n > max ? 'text-red-700' : 'text-text-muted'}`}>
        {n}/{max}
      </span>
    )
  }
  const message = (key: ProfileFormKey) => {
    const text = problemOf(key)
    return text ? (
      <p id={errorId(key)} className="text-xs text-red-700">
        {text}
      </p>
    ) : null
  }

  return (
    <div className="space-y-5">
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={`${idPrefix}-name`} className="label">
            {t("商家名稱")}</label>
          {counter(values.name, PROFILE_LIMITS.nameMax)}
        </div>
        <input
          id={`${idPrefix}-name`}
          className="input"
          value={values.name}
          onChange={(e) => set('name', e.target.value)}
          onBlur={() => touch('name')}
          disabled={disabled}
          autoComplete="off"
          aria-invalid={invalid('name')}
          aria-describedby={problemOf('name') ? errorId('name') : undefined}
        />
        {message('name')}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={`${idPrefix}-description`} className="label">
            {t("服務說明")}</label>
          {counter(values.description, PROFILE_LIMITS.descriptionMax)}
        </div>
        <textarea
          id={`${idPrefix}-description`}
          className="input min-h-[6rem]"
          rows={4}
          value={values.description}
          onChange={(e) => set('description', e.target.value)}
          onBlur={() => touch('description')}
          disabled={disabled}
          aria-invalid={invalid('description')}
          aria-describedby={problemOf('description') ? errorId('description') : undefined}
        />
        {message('description')}
      </div>

      <AmountField
        id={`${idPrefix}-price`}
        label={t("參考單價（每次呼叫）")}
        value={values.refPriceText}
        onChange={(value) => {
          touch('refPriceText')
          set('refPriceText', value)
        }}
        error={problemOf('refPriceText')}
        hint={t("只供參考，實際收費以供應商回應為準。")}
        disabled={disabled}
      />

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={`${idPrefix}-note`} className="label">
            {t("計價說明（選填）")}</label>
          {counter(values.priceNote, PROFILE_LIMITS.priceNoteMax)}
        </div>
        <textarea
          id={`${idPrefix}-note`}
          className="input"
          rows={2}
          value={values.priceNote}
          onChange={(e) => set('priceNote', e.target.value)}
          onBlur={() => touch('priceNote')}
          disabled={disabled}
          aria-invalid={invalid('priceNote')}
          aria-describedby={problemOf('priceNote') ? errorId('priceNote') : undefined}
        />
        {message('priceNote')}
      </div>

      <div className="space-y-1.5">
        <label htmlFor={`${idPrefix}-website`} className="label">
          {t("官網（選填）")}</label>
        <input
          id={`${idPrefix}-website`}
          className="input font-mono"
          placeholder="https://example.com"
          value={values.website}
          onChange={(e) => set('website', e.target.value)}
          onBlur={() => touch('website')}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid('website')}
          aria-describedby={problemOf('website') ? errorId('website') : undefined}
        />
        {message('website')}
      </div>

      <p className="text-xs text-text-muted">{t("商家資料會公開顯示在供應商目錄，由你的錢包簽名；Gateway 不會修改，也不審核內容。前後的空白會在送出前自動去掉。")}</p>
    </div>
  )
}
