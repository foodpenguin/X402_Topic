'use client'

/**
 * Provider 清單（TASK-FE-A5）。卡片的 className 與排版沿用原本的靜態版本。
 * 資料來源：GET /providers?page=1&pageSize=24（公開，不需錢包）。
 *
 *   名稱   endpointUrl 的主機名稱 ＋ 縮寫地址（Registry 沒有名稱欄位；不捏造名稱）
 *   類別   tags[0]，有值才顯示
 *   質押   stakeAmount（協議沒有定價資料，原「單次調用」價格欄改顯示質押）
 *   鏈     supportedChains[0] 的鏈名稱
 *   狀態   isActive：已質押註冊且可接受新憑證（不代表服務健康或經人工審核）
 *
 * 失敗時顯示錯誤與重試，不會退回任何範例資料。
 */
import { QueryFootnote } from '@/js/components/status/CardStatus'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import Notice from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { dataText, providerListText as text } from '@/lang/app'
import type { ProviderSummary } from '@/libs/api/types'
import { chainDisplayName } from '@/libs/chains'
import { formatUsdc, hostnameFromEndpoint, shortAddress } from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviders } from '@/libs/hooks/useGatewayQueries'

const cardClass =
  'group relative bg-white/60 backdrop-blur-md rounded-xl p-6 ' +
  'border border-gray-100 hover:border-amber-500/20 hover:bg-white ' +
  'transition-all duration-300 ease-out flex flex-col justify-between min-h-[180px]'

function ProviderCard({ provider }: { provider: ProviderSummary }) {
  const host = hostnameFromEndpoint(provider.endpointUrl)
  const address = shortAddress(provider.address) ?? dataText.placeholder
  const category = provider.tags[0] ?? ''
  const stake = formatUsdc(provider.stakeAmount)
  const chainId = provider.supportedChains[0]

  return (
    <div className={cardClass}>
      <div>
        <div className="flex justify-between items-start mb-3">
          <span className="text-[11px] uppercase tracking-widest text-gray-400 font-semibold">{category}</span>

          {provider.isActive ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-emerald-600 font-medium bg-emerald-50/60 px-2.5 py-0.5 rounded-md">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              {text.running}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs text-gray-400 font-medium bg-gray-50 px-2.5 py-0.5 rounded-md">
              <span className="w-1.5 h-1.5 rounded-full bg-gray-300" />
              {text.inactive}
            </span>
          )}
        </div>

        <h3 className="text-lg font-medium text-gray-900 tracking-tight group-hover:text-amber-600 transition-colors duration-300 break-all">
          {host ?? address}
        </h3>
        <p className="font-mono text-xs text-gray-400 mt-1">{host ? address : text.invalidEndpoint}</p>
      </div>

      <div className="mt-8 pt-4 border-t border-gray-50 flex items-center justify-between">
        <div>
          <span className="text-[11px] text-gray-400 block mb-0.5">{text.stake}</span>
          <span className="font-mono text-base font-semibold text-gray-800">
            {stake !== null ? `${stake} USDC` : dataText.unknown}
          </span>
        </div>

        <span className="font-mono text-xs text-gray-500 bg-gray-50/80 border border-gray-200/60 px-2.5 py-1 rounded-md">
          {typeof chainId === 'number' ? chainDisplayName(chainId) : dataText.placeholder}
        </span>
      </div>
    </div>
  )
}

function SkeletonCard() {
  return (
    <div className={cardClass} aria-hidden>
      <div>
        <div className="h-3 w-16 rounded bg-gray-200/80 animate-pulse mb-4" />
        <div className="h-5 w-40 rounded bg-gray-200/80 animate-pulse" />
      </div>
      <div className="mt-8 pt-4 border-t border-gray-50">
        <div className="h-4 w-24 rounded bg-gray-200/80 animate-pulse" />
      </div>
    </div>
  )
}

export default function ProviderGrid() {
  const envResult = useEnvironment()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null
  const providers = useProviders(scope)
  const view = providers.view

  const loading = view.state === 'loading' || (view.state === 'idle' && envResult.environment.status === 'loading')
  const list = view.state === 'ready' ? view.data : null

  return (
    <div className="max-w-6xl mx-auto">
      <div className="mb-6 space-y-3 empty:hidden">
        <EnvironmentNotice result={envResult} />
        {view.state === 'error' && (
          <Notice tone="error" title={dataText.loadFailed}>
            <QueryFootnote view={view} retry={providers.retry} />
          </Notice>
        )}
        {view.state === 'ready' && view.stale && (
          <Notice tone="warning">
            <QueryFootnote view={view} retry={providers.retry} />
          </Notice>
        )}
        {view.state === 'loading' && view.rateLimited && (
          <Notice tone="warning">
            <QueryFootnote view={view} retry={providers.retry} />
          </Notice>
        )}
      </div>

      {loading && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6" aria-busy="true">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
          <span className="sr-only">載入中</span>
        </div>
      )}

      {list && list.data.length === 0 && <p className="text-sm text-text-secondary text-center py-12">{text.empty}</p>}

      {list && list.data.length > 0 && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {list.data.map((provider) => (
              <ProviderCard key={provider.address} provider={provider} />
            ))}
          </div>
          <p className="mt-6 text-xs text-text-muted">
            {list.pagination.totalItems > list.data.length
              ? `${text.truncated(list.data.length, list.pagination.totalItems)} `
              : ''}
            {text.statusNote}
          </p>
        </>
      )}

      <SyncStatus result={envResult} />
    </div>
  )
}
