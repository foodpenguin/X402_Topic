'use client'
import { t, tc, tn } from '@/libs/i18n'

/**
 * 供應商（主從詳情）：左側為已質押註冊的供應商清單，右側為選取項目的完整資料。
 * 清單：GET /providers（依質押額排序，只含 isActive）；詳情：GET /providers/{address}。
 * 「運行中」只代表已質押註冊、可接受新憑證，不代表服務健康或經人工審核（無須許可加入）。
 * endpointUrl 由供應商自填，只顯示文字、不做成可點擊的連結。
 * 分享連結 `?p=` 指定的供應商不在已載入的第一頁時，直接以 GET /providers/{address} 取得；
 * 找不到時顯示「找不到這個供應商」，絕不改顯示清單中的另一個供應商（FP-7）。
 */
import { useMemo, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { KeyRound, Search, Server } from 'lucide-react'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText, CopyButton, EmptyState, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import type { ProviderSummary } from '@/libs/api/types'
import { isProviderNotRegistered } from '@/libs/api/errors'
import { chainDisplayName } from '@/libs/chains'
import { resolveProviderSelection } from '@/libs/data-view'
import { dateFromUnixSeconds, formatDateTime, hostnameFromEndpoint, isAddressLike, shortAddress } from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviderProfile, useProviders } from '@/libs/hooks/useGatewayQueries'

function displayName(provider: Pick<ProviderSummary, 'endpointUrl' | 'address'>): string {
  return hostnameFromEndpoint(provider.endpointUrl) ?? shortAddress(provider.address) ?? provider.address
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b-2 border-dashed border-line py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <dt className="label">{label}</dt>
      <dd className="min-w-0 text-sm text-ink sm:text-right">{children}</dd>
    </div>
  )
}

function ProviderDetail({ address, scope }: { address: string; scope: Parameters<typeof useProviderProfile>[0] }) {
  const profile = useProviderProfile(scope, address)
  const view = profile.view

  if (view.state === 'loading' || view.state === 'idle') {
    return (
      <div className="space-y-4 p-6" aria-busy="true">
        <div className="skeleton h-6 w-48" />
        <div className="skeleton h-4 w-72" />
        <div className="skeleton h-32 w-full" />
      </div>
    )
  }
  if (view.state === 'error') {
    return (
      <div className="p-6">
        {isProviderNotRegistered(view.error) ? (
          <EmptyState icon={<Server size={18} />} title={t("找不到這個供應商")}>
            {tn("{0} 沒有註冊，或已解除質押。", <span className="break-all font-mono text-xs">{address}</span>)}
          </EmptyState>
        ) : (
          <QueryFootnote view={view} retry={profile.retry} />
        )}
      </div>
    )
  }

  const p = view.data
  const host = hostnameFromEndpoint(p.endpointUrl)
  const cooldown = dateFromUnixSeconds(p.cooldownEnd)
  return (
    <div className="animate-in">
      <div className="flex items-start gap-4 p-6">
        <AddressAvatar address={p.address} size={40} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-lg font-bold text-ink">{host ?? shortAddress(p.address)}</h2>
            {p.isActive ? (
              <StatusBadge tone="success" title={t("已質押註冊，可接受新憑證")}>
                {t("運行中")}</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">{t("未接受新憑證")}</StatusBadge>
            )}
          </div>
          <AddressText address={p.address} full />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 px-6">
        <div className="brackets rounded-[14px] bg-ink-soft p-5 text-cream">
          <p className="font-pixel text-[11px] text-marigold">{t("STAKE · 質押")}</p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
            <Usdc value={p.stakeAmount} />
          </p>
          <p className="mt-1 text-xs text-on-dark">{t("爭議退款不足時由質押補足")}</p>
        </div>
        <div className="rounded-[14px] bg-surface-muted p-5">
          <p className="font-pixel text-[11px] text-text-muted">{t("EARNED · 累計收益")}</p>
          <p className="stat-value mt-1">
            <Usdc value={p.totalEarned} />
          </p>
          <p className="mt-1 text-xs text-text-muted">{t("含尚未上鏈的部分")}</p>
        </div>
      </div>

      <dl className="px-6 py-2">
        <Detail label={t("服務端點")}>
          {host ? (
            <span className="inline-flex items-center gap-1">
              <span className="break-all font-mono text-[0.8125rem]">{p.endpointUrl}</span>
              <CopyButton value={p.endpointUrl} label={t("複製端點")} />
            </span>
          ) : (
            <span className="text-text-muted">{t("端點格式無效")}</span>
          )}
        </Detail>
        <Detail label={t("網路")}>{p.supportedChains.map((id) => chainDisplayName(id)).join(t("、")) || '—'}</Detail>
        <Detail label={t("註冊時間")}>{formatDateTime(dateFromUnixSeconds(p.registeredAt)) ?? '—'}</Detail>
        <Detail label={t("進行中的爭議")}>
          {p.activeDisputeCount === null ? (
            '—'
          ) : p.activeDisputeCount > 0 ? (
            <StatusBadge tone="warning">{t("{0} 件", p.activeDisputeCount)}</StatusBadge>
          ) : (
            <span className="text-text-secondary">{t("無")}</span>
          )}
        </Detail>
        <Detail label={t("端對端加密公鑰")}>
          {p.pubKey ? (
            <span className="inline-flex items-center gap-1.5 text-text-secondary">
              <KeyRound size={14} aria-hidden />
              {t("已登記（X25519）")}</span>
          ) : (
            <span className="text-text-muted">{t("未登記")}</span>
          )}
        </Detail>
        {cooldown && <Detail label={t("解質押冷卻至")}>{formatDateTime(cooldown)}</Detail>}
      </dl>

      <div className="border-t-2 border-dashed border-line bg-surface-subtle px-6 py-4 text-xs text-text-secondary">
        {t("使用這個供應商：AI 代理以 SDK 向 Gateway 取得對此地址的支付憑證，再直接呼叫供應商的端點；請求內容不經過 Gateway。 「運行中」只代表已質押註冊，不代表服務品質經過審核。")}</div>
    </div>
  )
}

export default function ProvidersView() {
  const envResult = useEnvironment()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null
  const providers = useProviders(scope)
  const view = providers.view
  const list = view.state === 'ready' ? view.data : null

  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname() ?? '/providers'
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    if (!list) return []
    const q = query.trim().toLowerCase()
    if (!q) return list.data
    return list.data.filter(
      (p) => p.address.toLowerCase().includes(q) || p.endpointUrl.toLowerCase().includes(q)
    )
  }, [list, query])

  const selection = resolveProviderSelection(
    params?.get('p') ?? null,
    list ? list.data.map((p) => p.address) : null,
    filtered[0]?.address ?? null
  )
  const selected = selection.kind === 'address' ? selection.address : null
  // 搜尋框輸入完整地址、但不在已載入的清單中：提供直接查詢
  const typedAddress = query.trim()
  const lookup = isAddressLike(typedAddress) && !filtered.some((p) => p.address.toLowerCase() === typedAddress.toLowerCase()) ? typedAddress : null

  const select = (address: string) => router.replace(`${pathname}?p=${address}`, { scroll: false })
  const loading = view.state === 'loading' || (view.state === 'idle' && envResult.environment.status === 'loading')

  return (
    <>
      <PageHeader
        title={tc('nav', "供應商")}
        help="/docs/whitepaper#provider"
        description={t("已質押註冊、可接受新憑證的供應商。")}
      />
      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={envResult} />
        </div>

        <div className="card overflow-hidden lg:grid lg:grid-cols-[20rem_minmax(0,1fr)]">
          {/* 主：清單 */}
          <div className="bg-surface-subtle/60 lg:rounded-l-[20px]">
            <div className="p-3">
              <label className="relative block">
                <span className="sr-only">{t("搜尋供應商")}</span>
                <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" aria-hidden />
                <input
                  className="input pl-9"
                  placeholder={t("搜尋端點或地址")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  spellCheck={false}
                />
              </label>
            </div>

            {loading && (
              <ul className="divide-y-2 divide-dashed divide-line" aria-busy="true">
                {[0, 1, 2, 3].map((i) => (
                  <li key={i} className="flex items-center gap-3 px-4 py-3.5">
                    <span className="skeleton h-7 w-7 rounded-full" />
                    <span className="skeleton h-4 flex-1" />
                  </li>
                ))}
              </ul>
            )}
            {view.state === 'error' && (
              <div className="p-4">
                <QueryFootnote view={view} retry={providers.retry} />
              </div>
            )}
            {list && list.data.length === 0 && (
              <EmptyState icon={<Server size={18} />} title={t("目前沒有已註冊的供應商")} />
            )}
            {list && list.data.length > 0 && filtered.length === 0 && !lookup && (
              <EmptyState icon={<Search size={18} />} title={t("沒有符合搜尋的供應商")} />
            )}
            {lookup && (
              <div className="border-b-2 border-dashed border-line p-3">
                <button type="button" className="btn-secondary btn-sm w-full" onClick={() => select(lookup)}>
                  {t("直接查詢 {0}", shortAddress(lookup))}
                </button>
                <p className="mt-1.5 text-2xs text-text-muted">{t("清單只載入依質押額排序的前 {0} 筆，搜尋只比對已載入的部分。", list?.data.length ?? 0)}</p>
              </div>
            )}
            {filtered.length > 0 && (
              <ul className="max-h-[32rem] divide-y-2 divide-dashed divide-line overflow-y-auto" role="listbox" aria-label={t("供應商清單")}>
                {filtered.map((provider) => {
                  const active = provider.address === selected
                  return (
                    <li key={provider.address}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => select(provider.address)}
                        className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-[background-color,transform] duration-200 ${
                          active ? 'bg-brand-soft shadow-[inset_4px_0_0_rgb(var(--c-ember)),inset_0_0_0_1.5px_rgb(var(--c-ember)/var(--selected-ring))]' : 'hover:translate-x-1 hover:bg-surface-muted'
                        }`}
                      >
                        <AddressAvatar address={provider.address} size={28} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-ink">{displayName(provider)}</span>
                          <span className="block truncate font-mono text-xs text-text-muted">
                            {hostnameFromEndpoint(provider.endpointUrl) ? shortAddress(provider.address) : t("端點格式無效")}
                          </span>
                        </span>
                        <span className="shrink-0 text-right text-xs text-text-secondary">
                          <Usdc value={provider.stakeAmount} unit={false} />
                          <span className="block text-2xs text-text-muted">{t("質押")}</span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {list && list.pagination.totalItems > list.data.length && (
              <p className="border-t-2 border-dashed border-line px-4 py-2 text-xs text-text-muted">
                {t("依質押額顯示前 {0} 筆，共 {1} 筆", list.data.length, list.pagination.totalItems)}</p>
            )}
          </div>

          {/* 從：詳情 */}
          <div className="min-h-[24rem]">
            {selection.kind === 'not-found' ? (
              <EmptyState icon={<Server size={18} />} title={t("找不到這個供應商")}>
                {tn("連結中的地址（{0}）格式不正確。", <span className="break-all font-mono text-xs">{selection.requested.slice(0, 80)}</span>)}
              </EmptyState>
            ) : selected && scope ? (
              <ProviderDetail key={selected} address={selected} scope={scope} />
            ) : (
              !loading && <EmptyState icon={<Server size={18} />} title={t("選擇左側的供應商以查看詳情")} />
            )}
          </div>
        </div>

        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
