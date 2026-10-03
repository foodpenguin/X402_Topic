'use client'

/**
 * 業務資料查詢 hooks（TASK-FE-A3～A6）。
 *
 * 共同規則：
 * - 只有在環境為 ready（部署範圍已知）且具備所需地址時才送出請求。
 * - 快取鍵含 chainId、Vault 地址與帳戶地址（libs/query-keys.ts）。
 * - 不設定 placeholderData：鍵改變（換帳戶、換部署）後回到 loading，不沿用上一份資料。
 * - queryFn 把 React Query 的 AbortSignal 傳給 fetch：鍵改變或元件卸載時進行中的請求會被中止。
 * - 分頁隱藏時暫停輪詢；回到分頁時重新取得。
 */
import { useQuery, type QueryKey } from '@tanstack/react-query'
import {
  fetchProviderBalance,
  fetchProviderProfile,
  fetchProviders,
  fetchUserBalance,
  fetchUserMacaroonCount,
} from '@/libs/api/endpoints'
import type { ProviderBalance, ProviderList, ProviderProfile, UserBalance } from '@/libs/api/types'
import { toDataView, type DataView } from '@/libs/data-view'
import { DISABLED_KEY, queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { POLL_INTERVAL_MS, STALE_TIME_MS, pollIntervalMs, retryDelayMs, shouldRetry } from '@/libs/query-policy'

export interface GatewayQuery<T> {
  view: DataView<T>
  /** 手動重試；請求進行中時不會再送出第二個。 */
  retry: () => void
}

function useGatewayQuery<T>(args: {
  queryKey: QueryKey | null
  fetcher: (signal: AbortSignal) => Promise<T>
  intervalMs: number
}): GatewayQuery<T> {
  const enabled = args.queryKey !== null
  const query = useQuery<T>({
    queryKey: args.queryKey ?? DISABLED_KEY,
    queryFn: ({ signal }) => args.fetcher(signal),
    enabled,
    staleTime: STALE_TIME_MS,
    refetchInterval: (q) => pollIntervalMs(args.intervalMs, q.state.error),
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
      // cancelRefetch=false：已有請求進行中就沿用它，不重複送出。
      if (enabled) void query.refetch({ cancelRefetch: false })
    },
  }
}

export function useUserBalance(scope: DeploymentScope | null, address: string | null): GatewayQuery<UserBalance> {
  return useGatewayQuery({
    queryKey: scope && address ? queryKeys.userBalance(scope, address) : null,
    fetcher: (signal) => fetchUserBalance(address as string, { signal }),
    intervalMs: POLL_INTERVAL_MS.balance,
  })
}

export function useUserMacaroonCount(scope: DeploymentScope | null, address: string | null): GatewayQuery<number> {
  return useGatewayQuery({
    queryKey: scope && address ? queryKeys.userMacaroonCount(scope, address) : null,
    fetcher: (signal) => fetchUserMacaroonCount(address as string, { signal }),
    intervalMs: POLL_INTERVAL_MS.macaroonCount,
  })
}

export const PROVIDER_PAGE_SIZE = 24

export function useProviders(scope: DeploymentScope | null): GatewayQuery<ProviderList> {
  return useGatewayQuery({
    queryKey: scope ? queryKeys.providers(scope, 1, PROVIDER_PAGE_SIZE) : null,
    fetcher: (signal) => fetchProviders(1, PROVIDER_PAGE_SIZE, { signal }),
    intervalMs: POLL_INTERVAL_MS.providers,
  })
}

/** 未註冊時進入 error 狀態，錯誤為 404／40402（以 isProviderNotRegistered 判斷）。 */
export function useProviderProfile(scope: DeploymentScope | null, address: string | null): GatewayQuery<ProviderProfile> {
  return useGatewayQuery({
    queryKey: scope && address ? queryKeys.providerProfile(scope, address) : null,
    fetcher: (signal) => fetchProviderProfile(address as string, { signal }),
    intervalMs: POLL_INTERVAL_MS.providerProfile,
  })
}

/**
 * `enabled=false` 時不查詢（例如尚未確認此地址是已註冊的供應商）：
 * 未註冊地址的 balance 端點也會回 200 與全 0，直接顯示會被誤認為「零收益的供應商」。
 */
export function useProviderBalance(
  scope: DeploymentScope | null,
  address: string | null,
  enabled: boolean
): GatewayQuery<ProviderBalance> {
  return useGatewayQuery({
    queryKey: enabled && scope && address ? queryKeys.providerBalance(scope, address) : null,
    fetcher: (signal) => fetchProviderBalance(address as string, { signal }),
    intervalMs: POLL_INTERVAL_MS.balance,
  })
}
