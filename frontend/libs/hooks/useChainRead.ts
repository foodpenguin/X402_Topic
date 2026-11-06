'use client'
import { t } from '@/libs/i18n'

/**
 * 直接從鏈讀取的狀態（Exit、供應商註冊、錢包 USDC 餘額等）。
 * 與 Gateway 查詢共用快取、輪詢與畫面狀態規則；RPC 失敗時顯示「無法讀取鏈上狀態」，不顯示 0。
 */
import type { QueryKey } from '@tanstack/react-query'
import { ApiError } from '@/libs/api/errors'
import { POLL_INTERVAL_MS } from '@/libs/query-policy'
import { useGatewayQuery, type GatewayQuery } from '@/libs/hooks/useGatewayQueries'

export function useChainRead<T>(queryKey: QueryKey | null, read: () => Promise<T>, intervalMs: number = POLL_INTERVAL_MS.chainRead): GatewayQuery<T> {
  return useGatewayQuery<T>({
    queryKey,
    fetcher: async () => {
      try {
        return await read()
      } catch {
        throw new ApiError({ kind: 'network', message: t("無法讀取鏈上狀態（RPC 暫時無法連線）") })
      }
    },
    intervalMs,
  })
}
