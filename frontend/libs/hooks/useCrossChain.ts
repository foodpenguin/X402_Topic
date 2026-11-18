'use client'

/**
 * 跨鏈入金的查詢 hooks（規格 v3 §12）。規則與 useGatewayQueries.ts 相同：
 * 環境為 ready 才送出請求、快取鍵含部署範圍、不沿用上一份資料、分頁隱藏時暫停輪詢。
 * 單筆入金在進度不會再變化後停止輪詢。
 */
import { useQuery, type QueryKey } from '@tanstack/react-query'
import {
  fetchCrossChainConfig,
  fetchCrossChainDeposit,
  fetchCrossChainDeposits,
  fetchCrossChainQuote,
} from '@/libs/api/crosschain'
import type {
  CrossChainConfig,
  CrossChainDeposit,
  CrossChainDepositList,
  CrossChainMode,
  CrossChainQuote,
} from '@/libs/api/types'
import { isTerminalPhase } from '@/libs/crosschain'
import { toDataView, type DataView } from '@/libs/data-view'
import { DISABLED_KEY, queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { POLL_INTERVAL_MS, STALE_TIME_MS, pollIntervalMs, retryDelayMs, shouldRetry } from '@/libs/query-policy'

export interface CrossChainQuery<T> {
  view: DataView<T>
  retry: () => void
}

function useCrossChainQuery<T>(args: {
  queryKey: QueryKey | null
  fetcher: (signal: AbortSignal) => Promise<T>
  /** 回傳 false 表示不再輪詢 */
  intervalMs: (data: T | undefined) => number | false
  staleTime?: number
}): CrossChainQuery<T> {
  const enabled = args.queryKey !== null
  const query = useQuery<T>({
    queryKey: args.queryKey ?? DISABLED_KEY,
    queryFn: ({ signal }) => args.fetcher(signal),
    enabled,
    staleTime: args.staleTime ?? STALE_TIME_MS,
    refetchInterval: (q) => {
      const base = args.intervalMs(q.state.data)
      return base === false ? false : pollIntervalMs(base, q.state.error)
    },
    refetchIntervalInBackground: false,
    retry: shouldRetry,
    retryDelay: retryDelayMs,
  })
  return {
    view: toDataView<T>({
      status: query.status,
      fetchStatus: query.fetchStatus,
      data: enabled ? query.data : undefined,
      error: query.error,
      failureReason: query.failureReason,
      dataUpdatedAt: query.dataUpdatedAt,
      enabled,
    }),
    retry: () => {
      if (enabled) void query.refetch({ cancelRefetch: false })
    },
  }
}

export function useCrossChainConfig(scope: DeploymentScope | null): CrossChainQuery<CrossChainConfig> {
  return useCrossChainQuery({
    queryKey: scope ? queryKeys.crossChainConfig(scope) : null,
    fetcher: (signal) => fetchCrossChainConfig({ signal }),
    intervalMs: () => POLL_INTERVAL_MS.crossChainConfig,
  })
}

/**
 * amount 為 USDC 最小單位的十進位字串；null 表示尚未輸入有效金額（不送出請求）。
 * sourceChainId 是所選的來源鏈（Circle 費率依來源鏈而不同，快取鍵也分開）。
 */
export function useCrossChainQuote(
  scope: DeploymentScope | null,
  amount: string | null,
  mode: CrossChainMode,
  sourceChainId: number | null
): CrossChainQuery<CrossChainQuote> {
  return useCrossChainQuery({
    queryKey: scope && amount ? queryKeys.crossChainQuote(scope, amount, mode, sourceChainId) : null,
    fetcher: (signal) => fetchCrossChainQuote(amount as string, mode, { signal, sourceChainId }),
    intervalMs: () => POLL_INTERVAL_MS.crossChainConfig,
  })
}

export function useCrossChainDeposit(scope: DeploymentScope | null, id: string | null): CrossChainQuery<CrossChainDeposit> {
  return useCrossChainQuery({
    queryKey: scope && id ? queryKeys.crossChainDeposit(scope, id) : null,
    fetcher: (signal) => fetchCrossChainDeposit(id as string, { signal }),
    intervalMs: (data) => (data && isTerminalPhase(data.phase) ? false : POLL_INTERVAL_MS.crossChainDeposit),
    staleTime: 1_000,
  })
}

export const CROSSCHAIN_LIST_PAGE_SIZE = 10

export function useCrossChainDeposits(
  scope: DeploymentScope | null,
  address: string | null
): CrossChainQuery<CrossChainDepositList> {
  return useCrossChainQuery({
    queryKey: scope && address ? queryKeys.crossChainDeposits(scope, address) : null,
    fetcher: (signal) => fetchCrossChainDeposits(address as string, 1, CROSSCHAIN_LIST_PAGE_SIZE, { signal }),
    intervalMs: () => POLL_INTERVAL_MS.crossChainDeposits,
  })
}
