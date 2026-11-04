'use client'
import { t } from '@/libs/i18n'

/**
 * USDC 金額輸入：只接受十進位、最多 6 位小數，不經過浮點數（parseUsdcInput）。
 * 提供「全部」按鈕時填入上限的精確值。錯誤訊息由呼叫端依業務規則決定。
 */
import { formatUnitsExact, USDC_DECIMALS } from '@/libs/format'

export default function AmountField({
  id,
  label,
  value,
  onChange,
  max,
  maxLabel = t("全部"),
  hint,
  error,
  disabled,
  unit = 'USDC',
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  /** 可填入的上限（最小單位）；null 表示不提供「全部」 */
  max?: bigint | null
  maxLabel?: string
  hint?: string | null
  error?: string | null
  disabled?: boolean
  unit?: string
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <div className={`flex items-center rounded-t-xl border-b-[3px] bg-surface-muted focus-within:border-ember ${error ? 'border-red-600' : 'border-ink'}`}>
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-lg border-0 bg-transparent px-3 py-2.5 text-lg font-medium tabular-nums text-ink placeholder:text-text-muted focus:ring-0"
          placeholder="0.00"
          value={value}
          onChange={(event) => onChange(event.target.value.replace(/[^\d.]/g, ''))}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
        />
        <span className="px-1 text-sm text-text-muted">{unit}</span>
        {max !== undefined && max !== null && max > BigInt(0) && (
          <button
            type="button"
            className="mr-1.5 rounded-md px-2 py-1 text-xs font-medium text-text-secondary hover:bg-surface-muted hover:text-ink disabled:opacity-50"
            onClick={() => onChange(formatUnitsExact(max, USDC_DECIMALS, { group: false }))}
            disabled={disabled}
          >
            {maxLabel}
          </button>
        )}
      </div>
      {error ? (
        <p id={`${id}-error`} className="text-xs text-red-700">
          {error}
        </p>
      ) : (
        hint && (
          <p id={`${id}-hint`} className="text-xs text-text-muted">
            {hint}
          </p>
        )
      )}
    </div>
  )
}
