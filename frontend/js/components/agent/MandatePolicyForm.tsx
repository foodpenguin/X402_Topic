'use client'
import { t } from '@/libs/i18n'

/**
 * 政策表單：允許的供應商、付款限制（單次價格上限、單張憑證的圈存上限、每日呼叫次數），每小時簽發張數收在「進階」。
 * 允許的供應商在表單上只列已選的項目（名稱、端點主機名、短地址，不接受自主付款的另外標示）與移除按鈕；
 * 選取在「選擇供應商」大視窗（ProviderPickerDialog：付過款的、白名單、全部，左清單右明細）。
 * 代理區塊在錢包只看得到雜湊，所以簽名前把這幾項明列在表單裡，送出後的摘要也逐項列出。
 */
import { useMemo, useState, type FormEvent } from 'react'
import { ListChecks, X } from 'lucide-react'
import ProviderIdentity from '@/js/components/agent/ProviderIdentity'
import ProviderPickerDialog, { type LoadState } from '@/js/components/agent/ProviderPickerDialog'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import type { PolicyDocument } from '@/libs/agent-policy'
import type { ProviderSummary } from '@/libs/api/types'
import { parseMandateAmount } from '@/libs/mandate'
import type { PolicyInput } from '@/libs/mandate-flow'
import { buildPolicyInput, defaultPolicyForm, type PolicyFormProblem, type PolicyFormValues } from '@/libs/mandate-policy-form'
import { findChoice, providerChoices } from '@/libs/mandate-providers'
import type { DeploymentScope } from '@/libs/query-keys'

function problemText(problem: PolicyFormProblem): string {
  switch (problem) {
    case 'provider_invalid':
      return t("供應商地址格式不對。")
    case 'provider_zero':
      return t("供應商地址不可為零地址。")
    case 'too_many_providers':
      return t("供應商最多 100 個。")
    case 'per_hour':
    case 'per_provider_hour':
      return t("每小時張數要是 0 以上的整數。")
    case 'max_price':
      return t("單次價格上限要大於 0，最多 6 位小數。")
    case 'max_calls':
      return t("每日次數要是 1 以上的整數。")
    case 'max_cap':
      return t("單張圈存上限要大於 0，最多 6 位小數。")
  }
}

/** 目錄的載入狀態：只影響提示文字與是否逐一查詢，選取不受影響 */
export type DirectoryState = LoadState

/** 付過款的供應商（錢包最近的憑證的收款方，新到舊）與它的載入狀態 */
export interface PaidProviders {
  addresses: readonly string[]
  state: LoadState
}

function ProviderField({
  selected,
  onChange,
  scope,
  directory,
  directoryState,
  allowlist,
  paid,
  maxPrice,
  disabled,
}: {
  selected: string[]
  onChange: (next: string[]) => void
  scope: DeploymentScope | null
  directory: readonly ProviderSummary[]
  directoryState: DirectoryState
  allowlist: readonly AllowlistEntry[]
  paid: PaidProviders
  maxPrice: bigint | null
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  // 依已選的順序列出（找不到資料的地址也列，ProviderIdentity 會逐一查詢）
  const rows = useMemo(() => {
    const all = providerChoices({ directory, allowlist, selected })
    return selected.map((a) => findChoice(all, a)).filter((c): c is NonNullable<typeof c> => c !== null)
  }, [directory, allowlist, selected])

  return (
    <div className="space-y-2">
      {rows.length > 0 ? (
        <ul className="divide-y divide-line rounded-[10px] border border-line bg-surface" aria-label={t("已選的供應商")}>
          {rows.map((c) => (
            <li key={c.address} className="flex items-start gap-3 px-3 py-2">
              <span className="min-w-0 flex-1">
                <ProviderIdentity choice={c} scope={scope} directoryLoading={directoryState === 'loading'} compact />
              </span>
              <button
                type="button"
                className="btn-ghost btn-sm shrink-0 px-2"
                onClick={() => onChange(selected.filter((p) => p.toLowerCase() !== c.address.toLowerCase()))}
                disabled={disabled}
                aria-label={t("移除 {0}", c.title)}
              >
                <X size={14} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-[10px] border border-dashed border-line px-3 py-3 text-sm text-text-muted">{t("還沒選。清單是空的，Claude 不能自主付款。")}</p>
      )}
      <button type="button" className="btn-secondary btn-sm" onClick={() => setOpen(true)} disabled={disabled}>
        <ListChecks size={14} aria-hidden />
        {rows.length > 0 ? t("選擇供應商（已選 {0} 個）", rows.length) : t("選擇供應商")}
      </button>
      {directoryState === 'error' && <p className="text-xs text-text-muted">{t("供應商目錄暫時讀不到，只列出白名單與已選的地址。")}</p>}
      <ProviderPickerDialog
        open={open}
        onClose={() => setOpen(false)}
        selected={selected}
        onChange={onChange}
        scope={scope}
        directory={directory}
        directoryState={directoryState}
        allowlist={allowlist}
        paid={paid.addresses}
        paidState={paid.state}
        maxPrice={maxPrice}
      />
    </div>
  )
}

export default function MandatePolicyForm({
  maxPerLock,
  current,
  allowlist,
  scope,
  directory,
  directoryState,
  paid,
  addProviders,
  busy,
  disabled,
  onSubmit,
  onCancel,
}: {
  /** 委託的單張上限（最小單位字串）：預設值不超過它 */
  maxPerLock: string
  /** 現行政策（改設定時當起點）；沒有為 null */
  current: PolicyDocument | null
  allowlist: readonly AllowlistEntry[]
  /** 部署範圍（向 Gateway 搜尋與逐一查詢供應商用）；環境未就緒為 null */
  scope: DeploymentScope | null
  /** Gateway 的供應商目錄（第一頁） */
  directory: readonly ProviderSummary[]
  directoryState: DirectoryState
  paid: PaidProviders
  /** 打開表單時預先加入的供應商（例如從供應商頁按「加入支出委託」） */
  addProviders?: readonly string[]
  busy: boolean
  disabled: boolean
  onSubmit: (input: PolicyInput) => void
  onCancel?: () => void
}) {
  const [values, setValues] = useState<PolicyFormValues>(() => {
    const v = defaultPolicyForm({ maxPerLock, current })
    const extra = (addProviders ?? []).filter((a) => !v.providers.some((p) => p.toLowerCase() === a.toLowerCase()))
    return extra.length > 0 ? { ...v, providers: [...v.providers, ...extra] } : v
  })
  const [error, setError] = useState<string | null>(null)
  const set = (patch: Partial<PolicyFormValues>) => setValues((v) => ({ ...v, ...patch }))

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled || busy) return
    const built = buildPolicyInput(values, { exactHosts: current?.agent.exactHosts ?? [] })
    if (!built.ok) {
      setError(problemText(built.problem))
      return
    }
    setError(null)
    onSubmit(built.input)
  }

  const field = (id: string, label: string, value: string, key: keyof PolicyFormValues, mode: 'decimal' | 'numeric') => (
    <div>
      <label htmlFor={id} className="label mb-1 block">
        {label}
      </label>
      <input id={id} className="input" inputMode={mode} autoComplete="off" value={value} disabled={disabled || busy} onChange={(e) => set({ [key]: e.target.value } as Partial<PolicyFormValues>)} />
    </div>
  )

  return (
    <form className="space-y-5 rounded-[12px] bg-surface-subtle p-4" onSubmit={submit} aria-label={t("設定政策")}>
      <fieldset className="space-y-2" disabled={disabled || busy}>
        <legend className="mb-1 text-sm font-semibold text-ink">{t("1. 允許的供應商")}</legend>
        <ProviderField
          selected={values.providers}
          onChange={(providers) => set({ providers })}
          scope={scope}
          directory={directory}
          directoryState={directoryState}
          allowlist={allowlist}
          paid={paid}
          maxPrice={parseMandateAmount(values.maxPricePerCallUsdc)}
          disabled={disabled || busy}
        />
      </fieldset>

      <fieldset className="space-y-3" disabled={disabled || busy}>
        <legend className="mb-1 text-sm font-semibold text-ink">{t("2. 付款限制")}</legend>
        <div className="grid gap-3 sm:grid-cols-3">
          {field('policy-price', t("單次價格上限（USDC）"), values.maxPricePerCallUsdc, 'maxPricePerCallUsdc', 'decimal')}
          {field('policy-cap', t("單張憑證圈存上限（USDC）"), values.maxCapPerCredentialUsdc, 'maxCapPerCredentialUsdc', 'decimal')}
          {field('policy-calls', t("每日最多呼叫（次）"), values.maxCallsPerDay, 'maxCallsPerDay', 'numeric')}
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer text-text-secondary">{t("進階：每小時簽發張數")}</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {field('policy-per-hour', t("每小時最多簽發（張）"), values.maxIssuedPerHour, 'maxIssuedPerHour', 'numeric')}
            {field('policy-per-provider', t("每個供應商每小時（張）"), values.maxIssuedPerProviderPerHour, 'maxIssuedPerProviderPerHour', 'numeric')}
          </div>
        </details>
        <p className="text-xs text-text-muted">{t("錢包只顯示供應商與每小時張數；付款限制只有雜湊，以這裡列的為準。")}</p>
      </fieldset>

      {error && (
        <p role="alert" className="text-sm text-red-800">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="btn-primary btn-sm" disabled={disabled || busy} aria-busy={busy ? 'true' : undefined}>
          {busy ? t("處理中…") : t("簽名並送出")}
        </button>
        {onCancel && (
          <button type="button" className="btn-secondary btn-sm" onClick={onCancel} disabled={busy}>
            {t("取消")}
          </button>
        )}
      </div>
    </form>
  )
}
