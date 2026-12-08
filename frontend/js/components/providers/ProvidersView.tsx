'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 供應商（主從詳情）：左側為已質押註冊的供應商清單，右側為選取項目的完整資料。
 * 清單：GET /providers（只含 isActive；順序以 Gateway 為準：有商家資料者在前，其餘依質押由大到小）；詳情：GET /providers/{address}。
 * 搜尋：Gateway 的 `q` 只比對商家名稱（最多 60 字，輸入 debounce 後送出）；
 * 前端另外在已載入的清單（前 PROVIDER_PAGE_SIZE 筆）比對端點主機名與地址開頭（0x…），兩邊的結果合併後顯示；清單被截斷時在底部標明這個範圍。
 * 輸入完整地址時改為地址比對與直接查詢。
 * 「已質押」只代表已質押註冊、可接受新憑證，不代表服務健康或經人工審核（無須許可加入）。
 * 商家資料（名稱、說明、參考單價、官網）是供應商自己寫的不可信文字：只當成純文字顯示（React 預設轉義，不用 innerHTML），
 * 過長的說明收合；官網只有通過 https 驗證（safeWebsite）才做成連結，並加上 noopener noreferrer nofollow。
 * 參考單價只供參考，實際收費以供應商的 402 回應為準。沒有商家資料的供應商在詳情標示「資料未填」（清單不逐列標示），以端點主機名或位址當標題。
 * endpointUrl 由供應商自填，只顯示文字、不做成可點擊的連結。
 * 分享連結 `?p=` 指定的供應商不在已載入的第一頁時，直接以 GET /providers/{address} 取得；
 * 找不到時顯示「找不到這個供應商」，絕不改顯示清單中的另一個供應商。
 */
import { useEffect, useMemo, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Search, Server } from 'lucide-react'
import PageHeader from '@/js/components/PageHeader'
import { ClampedText, Website } from '@/js/components/providers/ProfileText'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText, CopyButton, EmptyState, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { isProviderNotRegistered } from '@/libs/api/errors'
import { chainDisplayName } from '@/libs/chains'
import { resolveProviderSelection } from '@/libs/data-view'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, hostnameFromEndpoint, isAddressLike, shortAddress } from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviderProfile, useProviders } from '@/libs/hooks/useGatewayQueries'
import { providerTitle } from '@/libs/provider-display'
import { PROFILE_LIMITS, normalizeSearchQuery } from '@/libs/provider-profile'
import type { ProviderSummary } from '@/libs/api/types'

/** 輸入停止這麼久之後才向 Gateway 搜尋 */
const SEARCH_DEBOUNCE_MS = 400

/** 沒有商家資料的徽章（標題改用端點主機名或位址） */
function MissingBadge() {
  return (
    <StatusBadge tone="neutral" title={t("這個供應商還沒有填寫商家資料")}>
      {t("資料未填")}</StatusBadge>
  )
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b-2 border-dashed border-line py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <dt className="label">{label}</dt>
      <dd className="min-w-0 text-sm text-ink sm:text-right">{children}</dd>
    </div>
  )
}

function ProviderDetail({ address, scope, preview }: { address: string; scope: Parameters<typeof useProviderProfile>[0]; preview: ProviderSummary | null }) {
  const profileQuery = useProviderProfile(scope, address)
  const view = profileQuery.view

  if (view.state === 'loading' || view.state === 'idle') {
    // 已經從清單知道的資料先顯示，詳情載入完才補上其餘欄位，切換時右側不會是空白
    return (
      <div aria-busy="true">
        {preview ? (
          <div className="flex items-start gap-4 p-6">
            <AddressAvatar address={preview.address} size={40} />
            <div className="min-w-0 flex-1 space-y-1">
              <h2 className="min-w-0 break-words text-lg font-bold text-ink">{providerTitle(preview)}</h2>
              <AddressText address={preview.address} full />
              {preview.profile && <p className="line-clamp-3 break-words pt-1 text-sm text-text-secondary">{preview.profile.description}</p>}
            </div>
          </div>
        ) : (
          <div className="space-y-2 p-6">
            <div className="skeleton h-6 w-48 !bg-line" />
            <div className="skeleton h-4 w-72 max-w-full !bg-line" />
          </div>
        )}
        <div className="space-y-3 px-6 pb-6">
          <p className="text-xs text-text-muted" role="status">{t("正在載入詳細資料…")}</p>
          <div className="skeleton h-24 w-full !bg-line" />
          <div className="skeleton h-32 w-full !bg-line" />
        </div>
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
          <QueryFootnote view={view} retry={profileQuery.retry} />
        )}
      </div>
    )
  }

  const p = view.data
  const host = hostnameFromEndpoint(p.endpointUrl)
  const cooldown = dateFromUnixSeconds(p.cooldownEnd)
  const profile = p.profile
  const refPrice = profile ? formatUsdc(profile.refPrice) : null
  return (
    <div className="animate-in">
      <div className="flex items-start gap-4 p-6">
        <AddressAvatar address={p.address} size={40} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words text-lg font-bold text-ink">{providerTitle(p)}</h2>
            {!profile && <MissingBadge />}
            {p.isActive ? (
              <StatusBadge tone="success" title={t("已質押註冊，可接受新憑證")}>
                {t("已質押")}</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">{t("未接受新憑證")}</StatusBadge>
            )}
            {p.pubKey && (
              <StatusBadge tone="neutral" title={t("已登記端對端加密公鑰：使用者可以把傳給供應商的內容加密（選用功能，與付款無關）")}>
                {t("支援加密")}</StatusBadge>
            )}
          </div>
          <AddressText address={p.address} full />
        </div>
      </div>

      {profile && (
        <div className="px-6 pb-4">
          <ClampedText text={profile.description} />
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 px-6">
        <div className="brackets rounded-[14px] bg-ink-soft p-4 text-cream sm:p-5">
          <p className="whitespace-nowrap font-pixel text-[11px] text-marigold">
            <span className="hidden sm:inline" aria-hidden>STAKE · </span>
            {t("質押")}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
            <Usdc value={p.stakeAmount} />
          </p>
          <p className="mt-1 text-xs text-on-dark">{t("爭議退款不足時由質押補足")}</p>
        </div>
        <div className="rounded-[14px] bg-surface-muted p-4 sm:p-5">
          <p className="whitespace-nowrap font-pixel text-[11px] text-text-muted">
            <span className="hidden sm:inline" aria-hidden>EARNED · </span>
            {t("累計收益")}
          </p>
          <p className="stat-value mt-1">
            <Usdc value={p.totalEarned} />
          </p>
          <p className="mt-1 text-xs text-text-muted">{t("含尚未上鏈的部分")}</p>
        </div>
      </div>

      <dl className="px-6 py-2">
        {profile && (
          <>
            <Detail label={t("參考單價")}>
              <span className="font-mono tabular-nums">{t("{0} USDC／次", refPrice ?? '—')}</span>
              <span className="mt-0.5 block text-xs text-text-muted">{t("只供參考，實際收費以供應商回應為準。")}</span>
            </Detail>
            {profile.priceNote !== '' && (
              <Detail label={t("計價說明")}>
                <span className="block whitespace-pre-line break-words">{profile.priceNote}</span>
              </Detail>
            )}
            {profile.website !== '' && (
              <Detail label={t("官網")}>
                <Website value={profile.website} />
              </Detail>
            )}
          </>
        )}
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
        {cooldown && <Detail label={t("解質押冷卻至")}>{formatDateTime(cooldown)}</Detail>}
      </dl>

      {profile ? (
        <p className="px-6 pb-3 text-2xs text-text-muted">
          {t("商家資料由供應商自己填寫並以錢包簽名（版本 {0}，{1}）。", profile.version, formatDateTime(dateFromUnixSeconds(profile.issuedAt)) ?? '—')}</p>
      ) : (
        <p className="px-6 pb-3 text-2xs text-text-muted">{t("這個供應商還沒有填寫商家資料。")}</p>
      )}

      <div className="border-t-2 border-dashed border-line bg-surface-subtle px-6 py-4 text-xs text-text-secondary">
        {t("使用這個供應商：AI 代理向 Gateway 取得付給這個地址的支付憑證後，直接呼叫供應商的端點，請求內容不經過 Gateway。「已質押」只代表已質押註冊，服務品質與商家資料都沒有經過審核。")}</div>
    </div>
  )
}

export default function ProvidersView() {
  const envResult = useEnvironment()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null

  const [query, setQuery] = useState('')
  // 輸入完整地址時不依名稱搜尋（改為地址比對與直接查詢）；其餘 debounce 後交給 Gateway 的 q
  const typedAddress = query.trim()
  const addressMode = isAddressLike(typedAddress)
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])
  const q = addressMode || isAddressLike(debounced.trim()) ? '' : normalizeSearchQuery(debounced)

  // base：未搜尋的清單（前端比對端點主機名與地址開頭用）；named：Gateway 依商家名稱搜尋的結果。
  // q 為空字串時兩者是同一個查詢（共用快取），named 不另外送出。
  const base = useProviders(scope, '')
  const named = useProviders(q === '' ? null : scope, q)
  const view = base.view
  const list = view.state === 'ready' ? view.data : null

  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname() ?? '/providers'

  // 順序沿用 Gateway。沒有搜尋時是整份清單；輸入完整地址時在已載入的清單中比對地址；
  // 其餘先放 Gateway 依商家名稱找到的結果，再補上已載入清單中端點主機名、地址開頭（0x…）或名稱符合的項目。
  const needle = normalizeSearchQuery(query).toLowerCase()
  // Gateway 的名稱搜尋結果要對得上目前輸入（輸入後 debounce 期間，手上的還是上一個字串的結果）
  const nameCurrent = q !== '' && q.toLowerCase() === needle
  const nameList = nameCurrent && named.view.state === 'ready' ? named.view.data : null
  const nameWaiting = needle !== '' && !addressMode && (!nameCurrent || named.view.state === 'loading' || named.view.state === 'idle')
  const filtered = useMemo<ProviderSummary[]>(() => {
    if (!list) return []
    if (needle === '') return list.data
    if (addressMode) {
      const typed = typedAddress.toLowerCase()
      return list.data.filter((p) => p.address.toLowerCase().includes(typed))
    }
    const seen = new Set<string>()
    const out: ProviderSummary[] = []
    const add = (p: ProviderSummary) => {
      const key = p.address.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      out.push(p)
    }
    const nameMatches = nameList ? nameList.data : []
    nameMatches.forEach(add)
    for (const p of list.data) {
      const host = hostnameFromEndpoint(p.endpointUrl)?.toLowerCase() ?? ''
      const hit =
        host.includes(needle) ||
        (needle.startsWith('0x') && p.address.toLowerCase().startsWith(needle)) ||
        (p.profile?.name.toLowerCase().includes(needle) ?? false)
      if (hit) add(p)
    }
    return out
  }, [list, nameList, needle, addressMode, typedAddress])

  // 搜尋中，網址指定（或先前點選）的供應商不在結果裡時，不繼續顯示它的詳情，改選結果的第一筆（沒有結果就清空）
  const requestedParam = params?.get('p') ?? null
  const searching = needle !== ''
  const requestedInResults =
    requestedParam !== null &&
    (filtered.some((p) => p.address.toLowerCase() === requestedParam.toLowerCase()) ||
      (addressMode && requestedParam.toLowerCase() === typedAddress.toLowerCase()))
  const requested = searching && !requestedInResults ? null : requestedParam

  const selection = resolveProviderSelection(
    requested,
    list ? list.data.map((p) => p.address) : null,
    filtered[0]?.address ?? null
  )
  const selected = selection.kind === 'address' ? selection.address : null
  // 搜尋框輸入完整地址、但不在已載入的清單中：提供直接查詢
  const lookup = addressMode && !filtered.some((p) => p.address.toLowerCase() === typedAddress.toLowerCase()) ? typedAddress : null

  const select = (address: string) => router.replace(`${pathname}?p=${address}`, { scroll: false })
  const loading = view.state === 'loading' || (view.state === 'idle' && envResult.environment.status === 'loading')
  // 預覽：先找整份清單，再找 Gateway 依名稱搜尋的結果（名稱搜尋可能找到不在第一頁的供應商）
  const previewOf = (address: string): ProviderSummary | null => {
    const key = address.toLowerCase()
    const match = (p: ProviderSummary) => p.address.toLowerCase() === key
    return list?.data.find(match) ?? nameList?.data.find(match) ?? null
  }
  const partialSearch = searching && !addressMode && list !== null && list.pagination.totalItems > list.data.length

  return (
    <>
      <PageHeader
        title={t("供應商目錄")}
        help="/docs/provider"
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
                  placeholder={t("搜尋商家名稱、端點網域或地址")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  maxLength={PROFILE_LIMITS.queryMax}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </div>

            {(loading || (searching && !addressMode && nameWaiting && filtered.length === 0)) && (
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
                <QueryFootnote view={view} retry={base.retry} />
              </div>
            )}
            {view.state === 'ready' && nameCurrent && named.view.state === 'error' && (
              <div className="p-4">
                <QueryFootnote view={named.view} retry={named.retry} />
              </div>
            )}
            {list && list.data.length === 0 && (
              <EmptyState icon={<Server size={18} />} title={t("目前沒有已註冊的供應商")} />
            )}
            {list && list.data.length > 0 && filtered.length === 0 && !lookup && !nameWaiting && (
              <EmptyState icon={<Search size={18} />} title={t("沒有符合搜尋的供應商")}>
                {q !== '' && t("找不到符合的商家名稱、端點網域或地址開頭。")}
              </EmptyState>
            )}
            {lookup && (
              <div className="border-b-2 border-dashed border-line p-3">
                <button type="button" className="btn-secondary btn-sm w-full" onClick={() => select(lookup)}>
                  {t("直接查詢 {0}", shortAddress(lookup))}
                </button>
                <p className="mt-1.5 text-2xs text-text-muted">{t("清單只載入前 {0} 筆，地址只比對已載入的部分。", list?.data.length ?? 0)}</p>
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
                          <span className="flex items-center gap-2">
                            <span className="min-w-0 truncate text-sm font-medium text-ink">{providerTitle(provider)}</span>
                          </span>
                          {provider.profile && (
                            <span className="mt-0.5 line-clamp-2 break-words text-xs text-text-secondary">{provider.profile.description}</span>
                          )}
                          <span className="block truncate font-mono text-xs text-text-muted">
                            {provider.profile
                              ? `${t("{0} USDC／次", formatUsdc(provider.profile.refPrice) ?? '—')} · ${shortAddress(provider.address)}`
                              : hostnameFromEndpoint(provider.endpointUrl)
                                ? shortAddress(provider.address)
                                : t("端點格式無效")}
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
                {t("顯示前 {0} 筆，共 {1} 筆", list.data.length, list.pagination.totalItems)}
                {partialSearch && ` ${t("端點網域與地址只比對這 {0} 筆。", list.data.length)}`}
              </p>
            )}
          </div>

          {/* 從：詳情 */}
          <div className="min-h-[24rem]">
            {selection.kind === 'not-found' ? (
              <EmptyState icon={<Server size={18} />} title={t("找不到這個供應商")}>
                {tn("連結中的地址（{0}）格式不正確。", <span className="break-all font-mono text-xs">{selection.requested.slice(0, 80)}</span>)}
              </EmptyState>
            ) : selected && scope ? (
              <ProviderDetail key={selected} address={selected} scope={scope} preview={previewOf(selected)} />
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
