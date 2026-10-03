'use client'

/**
 * `GET /meta` 與環境狀態（TASK-FE-A1、A7）。
 * 預期鏈來自 NEXT_PUBLIC_CHAIN_ID，實際鏈與合約地址來自 Gateway；兩者一致才進入 ready。
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchMeta } from '@/libs/api/endpoints'
import { toApiError } from '@/libs/api/errors'
import { appConfig, blockingIssues } from '@/libs/config'
import { deriveEnvironment, type EnvironmentState } from '@/libs/environment'
import { queryKeys } from '@/libs/query-keys'
import { POLL_INTERVAL_MS, STALE_TIME_MS, pollIntervalMs, retryDelayMs, shouldRetry } from '@/libs/query-policy'

const configUsable =
  blockingIssues(appConfig).length === 0 && appConfig.apiBaseUrl !== null && appConfig.expectedChainId !== null

export function useMetaQuery() {
  return useQuery({
    queryKey: queryKeys.meta(appConfig.apiBaseUrl),
    queryFn: ({ signal }) => fetchMeta({ signal }),
    enabled: configUsable,
    staleTime: STALE_TIME_MS,
    refetchInterval: (query) => pollIntervalMs(POLL_INTERVAL_MS.meta, query.state.error),
    refetchIntervalInBackground: false,
    retry: shouldRetry,
    retryDelay: retryDelayMs,
  })
}

export interface EnvironmentResult {
  environment: EnvironmentState
  /** 重新向 Gateway 取得 meta；設定錯誤時無作用（需修正環境變數並重新啟動）。 */
  retry: () => void
  isFetching: boolean
  /** 最近一次成功取得 meta 的時間（毫秒）；從未成功為 0。 */
  metaUpdatedAt: number
}

export function useEnvironment(): EnvironmentResult {
  const query = useMetaQuery()
  const { data, error, status, refetch, isFetching, dataUpdatedAt } = query

  const environment = useMemo(
    () => deriveEnvironment(appConfig, { data, error: status === 'error' ? toApiError(error) : null }),
    [data, error, status]
  )

  return {
    environment,
    retry: () => {
      if (configUsable) void refetch()
    },
    isFetching,
    metaUpdatedAt: dataUpdatedAt,
  }
}
