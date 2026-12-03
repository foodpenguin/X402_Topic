'use client'
import { t } from '@/libs/i18n'

/**
 * 政策表單：允許的供應商（白名單的地址項目快速選取，也可手動輸入）、每小時簽發張數、
 * 代理區塊（單次價格上限、每日呼叫次數、單張憑證的圈存上限）。
 * 代理區塊在錢包只看得到雜湊，所以簽名前把這幾項明列在表單裡，送出後的摘要也逐項列出。
 */
import { useMemo, useState, type FormEvent } from 'react'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import type { PolicyDocument } from '@/libs/agent-policy'
import type { PolicyInput } from '@/libs/mandate-flow'
import { buildPolicyInput, defaultPolicyForm, providerQuickPicks, type PolicyFormProblem, type PolicyFormValues } from '@/libs/mandate-policy-form'
import { shortAddress } from '@/libs/format'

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

export default function MandatePolicyForm({
  maxPerLock,
  current,
  allowlist,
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
  busy: boolean
  disabled: boolean
  onSubmit: (input: PolicyInput) => void
  onCancel?: () => void
}) {
  const [values, setValues] = useState<PolicyFormValues>(() => defaultPolicyForm({ maxPerLock, current }))
  const [manual, setManual] = useState('')
  const [error, setError] = useState<string | null>(null)
  const picks = useMemo(() => providerQuickPicks(allowlist), [allowlist])
  const has = (address: string) => values.providers.some((p) => p.toLowerCase() === address.toLowerCase())
  const set = (patch: Partial<PolicyFormValues>) => setValues((v) => ({ ...v, ...patch }))
  const toggle = (address: string) => set({ providers: has(address) ? values.providers.filter((p) => p.toLowerCase() !== address.toLowerCase()) : [...values.providers, address] })
  const labelOf = (address: string) => picks.find((p) => p.address.toLowerCase() === address.toLowerCase())?.label ?? ''

  const addManual = () => {
    const value = manual.trim()
    if (value === '') return
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
      setError(problemText('provider_invalid'))
      return
    }
    setError(null)
    if (!has(value)) set({ providers: [...values.providers, value] })
    setManual('')
  }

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
    <form className="space-y-4 rounded-[12px] bg-surface-subtle p-4" onSubmit={submit} aria-label={t("設定政策")}>
      <fieldset className="space-y-2" disabled={disabled || busy}>
        <legend className="label mb-1">{t("允許的供應商")}</legend>
        {picks.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {picks.map((p) => (
              <label key={p.address} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={has(p.address)} onChange={() => toggle(p.address)} />
                <span>{p.label !== '' ? p.label : shortAddress(p.address)}</span>
              </label>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <input className="input font-mono" aria-label={t("供應商地址")} placeholder="0x…" autoComplete="off" spellCheck={false} value={manual} onChange={(e) => setManual(e.target.value)} />
          <button type="button" className="btn-secondary btn-sm" onClick={addManual}>
            {t("加入")}
          </button>
        </div>
        {values.providers.length === 0 ? (
          <p className="text-xs text-text-muted">{t("清單是空的，Claude 不能自主付款。")}</p>
        ) : (
          <ul className="space-y-1">
            {values.providers.map((p) => (
              <li key={p.toLowerCase()} className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0 break-all font-mono text-xs" title={p}>
                  {labelOf(p) !== '' ? `${labelOf(p)} · ` : ''}
                  {p}
                </span>
                <button type="button" className="btn-ghost btn-sm" onClick={() => toggle(p)}>
                  {t("移除")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        {field('policy-per-hour', t("每小時最多簽發（張）"), values.maxIssuedPerHour, 'maxIssuedPerHour', 'numeric')}
        {field('policy-per-provider', t("每個供應商每小時（張）"), values.maxIssuedPerProviderPerHour, 'maxIssuedPerProviderPerHour', 'numeric')}
        {field('policy-price', t("單次價格上限（USDC）"), values.maxPricePerCallUsdc, 'maxPricePerCallUsdc', 'decimal')}
        {field('policy-calls', t("每日最多呼叫（次）"), values.maxCallsPerDay, 'maxCallsPerDay', 'numeric')}
        {field('policy-cap', t("單張憑證圈存上限（USDC）"), values.maxCapPerCredentialUsdc, 'maxCapPerCredentialUsdc', 'decimal')}
      </div>
      <p className="text-xs text-text-muted">{t("錢包只顯示供應商與每小時張數；後三項只有雜湊，以這裡列的為準。")}</p>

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
          <button type="button" className="btn-ghost btn-sm" onClick={onCancel} disabled={busy}>
            {t("取消")}
          </button>
        )}
      </div>
    </form>
  )
}
