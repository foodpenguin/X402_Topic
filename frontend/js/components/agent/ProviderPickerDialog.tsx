'use client'
import { t } from '@/libs/i18n'

/**
 * 「選擇供應商」大視窗（政策表單的允許清單）：版面沿用供應商頁，左邊清單、右邊完整明細（ProviderDetail）；手機上全螢幕，
 * 清單與明細切換顯示。勾選即加入或移出（沒有另外的加入按鈕），按「完成」回到表單。
 *
 * 清單分三個來源：付過款的（錢包最近 100 張憑證的收款方）、白名單、全部（白名單＋目錄第一頁＋已選）。
 * 搜尋：已載入的項目比對名稱、主機名、暱稱與地址開頭；在「全部」另外把名稱 debounce 後交給 Gateway 的 q，結果合併顯示；
 * 輸入完整地址時把它列在最前面，可以直接勾選（明細向 Gateway 查詢）。名稱搜尋選到的項目在清除搜尋後仍留在清單裡。
 * 每一列標出參考單價（超過表單的單次價格上限時提醒）與是否接受自主付款；這兩項都只作提醒，選取不受限制。
 * 數量有上限（POLICY_LIMITS.maxAllowedProviders）：「全部勾選」只加到上限為止，超過時在底部提醒。
 * 視窗以 portal 掛在 body：表單裡的 fieldset 與 Enter 送出都不會影響它。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Search, Server, X } from 'lucide-react'
import { ChoiceBody, useChoiceDetails, type ChoiceDetails } from '@/js/components/agent/ProviderIdentity'
import { DelegationBadge } from '@/js/components/providers/DelegationBadge'
import ProviderDetail from '@/js/components/providers/ProviderDetail'
import { EmptyState } from '@/js/components/ui/primitives'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import { POLICY_LIMITS } from '@/libs/agent-policy'
import type { ProviderSummary } from '@/libs/api/types'
import { formatUsdc, isAddressLike } from '@/libs/format'
import { useFocusTrap } from '@/libs/hooks/useFocusTrap'
import { useProviders } from '@/libs/hooks/useGatewayQueries'
import { filterChoices, priceOverLimit, providerChoices, type ChoiceSource, type ProviderChoice } from '@/libs/mandate-providers'
import { normalizeSearchQuery } from '@/libs/provider-profile'
import type { DeploymentScope } from '@/libs/query-keys'

/** 輸入停止這麼久之後才向 Gateway 依名稱搜尋（與供應商頁相同） */
const SEARCH_DEBOUNCE_MS = 400

export type LoadState = 'loading' | 'ready' | 'error' | 'idle'

const SOURCES: { id: ChoiceSource; label: () => string }[] = [
  { id: 'paid', label: () => t("付過款的") },
  { id: 'allowlist', label: () => t("白名單") },
  { id: 'all', label: () => t("全部") },
]

/** 提醒：不支援自主付款、超過單次價格上限、未註冊或未啟用 */
function warnings(shown: ChoiceDetails, maxPrice: bigint | null): string[] {
  const out: string[] = []
  if (shown.flag) out.push(shown.flag)
  if (shown.delegation?.status === 'unsupported') out.push(t("這家不接受自主付款：加入後 Claude 每次付款仍要你核准。"))
  if (priceOverLimit(shown.refPrice, maxPrice)) out.push(t("參考單價超過你設的單次價格上限，超過的呼叫無法自主付款。"))
  return out
}

function Row({
  choice,
  checked,
  active,
  scope,
  directoryLoading,
  maxPrice,
  onToggle,
  onOpen,
}: {
  choice: ProviderChoice
  checked: boolean
  active: boolean
  scope: DeploymentScope | null
  directoryLoading: boolean
  maxPrice: bigint | null
  onToggle: () => void
  onOpen: () => void
}) {
  const shown = useChoiceDetails(choice, scope, directoryLoading)
  const over = priceOverLimit(shown.refPrice, maxPrice)
  return (
    <li className={active ? 'bg-brand-soft shadow-[inset_4px_0_0_rgb(var(--c-ember))]' : 'hover:bg-surface-muted'}>
      <div className="flex items-start gap-3 px-4 py-3">
        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0" checked={checked} onChange={onToggle} aria-label={t("允許 {0}", shown.title)} />
        <button type="button" className="min-w-0 flex-1 text-left" onClick={onOpen} aria-current={active ? 'true' : undefined}>
          <ChoiceBody choice={choice} shown={{ ...shown, delegation: null }} compact />
          <span className="mt-1 flex flex-wrap items-center gap-2 text-xs">
            {shown.refPrice !== null && (
              <span className={over ? 'font-medium text-amber-800' : 'text-text-secondary'}>
                {t("{0} USDC／次", formatUsdc(shown.refPrice) ?? '—')}
                {over && ` · ${t("超過單次上限")}`}
              </span>
            )}
            {shown.delegation && <DelegationBadge delegation={shown.delegation} />}
          </span>
        </button>
      </div>
    </li>
  )
}

/** 明細上方：勾選框與提醒 */
function DetailHeader({ choice, checked, scope, maxPrice, onToggle }: { choice: ProviderChoice; checked: boolean; scope: DeploymentScope | null; maxPrice: bigint | null; onToggle: () => void }) {
  const shown = useChoiceDetails(choice, scope, false)
  const list = warnings(shown, maxPrice)
  return (
    <div className="space-y-2 border-b-2 border-dashed border-line bg-surface-subtle px-6 py-4">
      <label className="flex cursor-pointer items-center gap-3">
        <input type="checkbox" className="h-5 w-5" checked={checked} onChange={onToggle} />
        <span className="text-sm font-semibold text-ink">{t("允許 Claude 付款給這個供應商")}</span>
      </label>
      {list.map((w) => (
        <p key={w} className="text-xs text-amber-800">
          {w}
        </p>
      ))}
    </div>
  )
}

export default function ProviderPickerDialog({
  open,
  onClose,
  selected,
  onChange,
  scope,
  directory,
  directoryState,
  allowlist,
  paid,
  paidState,
  maxPrice,
}: {
  open: boolean
  onClose: () => void
  selected: string[]
  onChange: (next: string[]) => void
  scope: DeploymentScope | null
  /** Gateway 的供應商目錄（第一頁） */
  directory: readonly ProviderSummary[]
  directoryState: LoadState
  allowlist: readonly AllowlistEntry[]
  /** 付過款的供應商（新到舊） */
  paid: readonly string[]
  paidState: LoadState
  /** 表單目前的單次價格上限（USDC 最小單位）；不合法為 null（不提醒） */
  maxPrice: bigint | null
}) {
  const panel = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useFocusTrap(panel, open)
  useEffect(() => {
    if (!open) return
    const returnFocus = document.activeElement as HTMLElement | null
    panel.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
      returnFocus?.focus?.()
    }
  }, [open])

  const [source, setSource] = useState<ChoiceSource>('all')
  // 預設分頁：付款紀錄還在讀或有紀錄時從「付過款的」開始，否則看全部；使用者自己切換過分頁就不再改
  const sourcePicked = useRef(false)
  useEffect(() => {
    if (!open) {
      sourcePicked.current = false
      return
    }
    if (!sourcePicked.current) setSource(paidState === 'loading' || paid.length > 0 ? 'paid' : 'all')
  }, [open, paidState, paid.length])
  const pickSource = (next: ChoiceSource) => {
    sourcePicked.current = true
    setSource(next)
  }

  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])
  const typed = query.trim()
  const needle = normalizeSearchQuery(query)
  const nameSearch = source === 'all' && !typed.startsWith('0x') && !debounced.trim().startsWith('0x')
  const q = nameSearch ? normalizeSearchQuery(debounced) : ''
  const named = useProviders(open && q !== '' ? scope : null, q)
  const nameCurrent = q !== '' && q.toLowerCase() === needle.toLowerCase()
  const nameList = nameCurrent && named.view.state === 'ready' ? named.view.data.data : null
  const nameWaiting = nameSearch && needle !== '' && (!nameCurrent || named.view.state === 'loading')

  // 名稱搜尋選到的項目：清除搜尋後仍留在「全部」裡（勾選不改變清單組成，避免項目跳位）
  const [kept, setKept] = useState<ProviderSummary[]>([])
  const loaded = useMemo(() => [...directory, ...kept, ...(nameList ?? [])], [directory, kept, nameList])
  const choices = useMemo(() => providerChoices({ directory: loaded, allowlist, selected, source, paid }), [loaded, allowlist, selected, source, paid])
  const shown = useMemo(() => {
    const local = new Set(filterChoices(choices, query).map((c) => c.address))
    const byName = new Set((nameList ?? []).map((p) => p.address.toLowerCase()))
    const list = choices.filter((c) => local.has(c.address) || byName.has(c.address.toLowerCase()))
    // 輸入完整地址而且不在清單：列在最前面，可以直接勾選
    if (isAddressLike(typed) && !choices.some((c) => c.address.toLowerCase() === typed.toLowerCase())) {
      const extra = providerChoices({ directory: loaded, allowlist, selected: [typed] }).find((c) => c.address.toLowerCase() === typed.toLowerCase())
      if (extra) return [extra, ...list]
    }
    return list
  }, [choices, query, nameList, typed, loaded, allowlist])

  const [active, setActive] = useState<string | null>(null)
  const [mobileDetail, setMobileDetail] = useState(false)
  const activeChoice = shown.find((c) => c.address === active) ?? shown[0] ?? null

  const has = (address: string) => selected.some((p) => p.toLowerCase() === address.toLowerCase())
  const keep = (c: ProviderChoice) => {
    const p = nameList?.find((n) => n.address.toLowerCase() === c.address.toLowerCase())
    if (p && !kept.some((k) => k.address === p.address)) setKept((x) => [...x, p])
  }
  const toggle = (c: ProviderChoice) => {
    if (has(c.address)) {
      onChange(selected.filter((p) => p.toLowerCase() !== c.address.toLowerCase()))
      return
    }
    keep(c)
    onChange([...selected, c.address])
  }
  const limit = POLICY_LIMITS.maxAllowedProviders
  const room = Math.max(0, limit - selected.length)
  const addAll = () => {
    const add = shown.filter((c) => !has(c.address)).slice(0, room)
    add.forEach(keep)
    if (add.length > 0) onChange([...selected, ...add.map((c) => c.address)])
  }

  if (!open || typeof document === 'undefined') return null

  const directoryLoading = directoryState === 'loading'
  const sourceLoading = (source === 'paid' && paidState === 'loading') || (source === 'all' && directoryLoading) || nameWaiting
  const emptyText = (() => {
    if (sourceLoading) return t("搜尋中…")
    if (needle !== '') return t("沒有符合的供應商。")
    if (source === 'paid') return paidState === 'error' ? t("付款紀錄讀不到。") : t("還沒有付款紀錄。")
    if (source === 'allowlist') return t("白名單沒有供應商地址。")
    return t("沒有符合的供應商。")
  })()
  const unchecked = shown.filter((c) => !has(c.address)).length

  return createPortal(
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={t("選擇供應商")}>
      <div className="animate-overlay absolute inset-0 bg-scrim/40" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        tabIndex={-1}
        className="absolute inset-0 flex flex-col overflow-hidden bg-surface shadow-pop outline-none sm:inset-6 sm:rounded-[20px] lg:inset-x-auto lg:left-1/2 lg:w-[min(72rem,calc(100vw-3rem))] lg:-translate-x-1/2"
      >
        <div className="flex items-center justify-between gap-3 bg-ink-soft px-5 py-3.5 text-cream">
          <h2 className="truncate text-base font-bold">{t("選擇供應商")}</h2>
          <button type="button" className="-mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-cream transition-colors hover:bg-cream/10" onClick={onClose} aria-label={t("關閉")}>
            <X size={18} />
          </button>
        </div>

        <div className="grid min-h-0 flex-1 lg:grid-cols-[24rem_minmax(0,1fr)]">
          {/* 清單 */}
          <div className={`min-h-0 flex-col border-line bg-surface-subtle/60 lg:flex lg:border-r-2 lg:border-dashed ${mobileDetail ? 'hidden' : 'flex'}`}>
            <div className="space-y-2 p-3">
              <label className="relative block">
                <span className="sr-only">{t("搜尋供應商")}</span>
                <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" aria-hidden />
                <input
                  className="input pl-9"
                  type="search"
                  placeholder={t("搜尋名稱、網址，或貼上 0x 地址")}
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t("供應商來源")}>
                {SOURCES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={source === s.id}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${source === s.id ? 'bg-ink text-cream' : 'bg-surface text-text-secondary hover:bg-surface-muted'}`}
                    onClick={() => pickSource(s.id)}
                  >
                    {s.label()}
                  </button>
                ))}
                <span className="flex-1" />
                <button type="button" className="btn-ghost btn-sm" onClick={addAll} disabled={unchecked === 0 || room === 0}>
                  {t("全部勾選")}
                </button>
              </div>
            </div>
            <ul className="min-h-0 flex-1 divide-y-2 divide-dashed divide-line overflow-y-auto border-t-2 border-dashed border-line" aria-label={t("供應商")}>
              {shown.map((c) => (
                <Row
                  key={c.address}
                  choice={c}
                  checked={has(c.address)}
                  active={activeChoice?.address === c.address}
                  scope={scope}
                  directoryLoading={directoryLoading}
                  maxPrice={maxPrice}
                  onToggle={() => toggle(c)}
                  onOpen={() => {
                    setActive(c.address)
                    setMobileDetail(true)
                  }}
                />
              ))}
              {shown.length === 0 && <li className="px-4 py-6 text-sm text-text-muted">{emptyText}</li>}
            </ul>
            {source === 'paid' && <p className="border-t-2 border-dashed border-line px-4 py-2 text-2xs text-text-muted">{t("你的錢包最近 100 張憑證的收款方，新的在前。")}</p>}
          </div>

          {/* 明細 */}
          <div className={`min-h-0 overflow-y-auto lg:block ${mobileDetail ? 'block' : 'hidden'}`}>
            <div className="border-b-2 border-dashed border-line px-4 py-2 lg:hidden">
              <button type="button" className="btn-ghost btn-sm" onClick={() => setMobileDetail(false)}>
                <ArrowLeft size={14} aria-hidden />
                {t("回到清單")}
              </button>
            </div>
            {activeChoice ? (
              <>
                <DetailHeader key={`h-${activeChoice.address}`} choice={activeChoice} checked={has(activeChoice.address)} scope={scope} maxPrice={maxPrice} onToggle={() => toggle(activeChoice)} />
                {scope && <ProviderDetail key={activeChoice.address} address={activeChoice.address} scope={scope} preview={loaded.find((p) => p.address.toLowerCase() === activeChoice.address.toLowerCase()) ?? null} embedded />}
              </>
            ) : (
              <EmptyState icon={<Server size={18} />} title={t("選擇左側的供應商以查看詳情")} />
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-dashed border-line px-5 py-3">
          {selected.length > limit ? (
            <p className="text-sm font-medium text-amber-800">{t("已選 {0} 個，最多 {1} 個：請取消勾選 {2} 個才能儲存。", selected.length, limit, selected.length - limit)}</p>
          ) : (
            <p className="text-sm text-text-secondary">
              {selected.length === 0 ? t("還沒選。清單是空的，Claude 不能自主付款。") : selected.length === limit ? t("已選 {0} 個（已達上限）。", selected.length) : t("已選 {0} 個。", selected.length)}
            </p>
          )}
          <button type="button" className="btn-primary btn-sm" onClick={onClose}>
            {t("完成")}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
