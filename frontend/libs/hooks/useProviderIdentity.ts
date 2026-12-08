'use client'

/**
 * 目前錢包位址是不是供應商（側欄的供應商群組、主控台入口的首頁決定）。
 * 規則與快取見 libs/provider-identity.ts：只用 Gateway 的 GET /providers/{address} 這一個請求，不讀鏈，
 * 結果以 chainId 與位址為鍵存在 sessionStorage。換帳戶時鍵不同，會重新判斷。
 */
import { useCallback } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { fetchProviderProfile } from '@/libs/api/endpoints'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import {
  NONE_TTL_MS,
  clearCachedIdentity,
  lookupProviderIdentity,
  readCachedIdentity,
  sessionStorageOrNull,
  writeCachedIdentity,
  type ProviderIdentity,
  type ProviderLookup,
} from '@/libs/provider-identity'
import { DISABLED_KEY, queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { retryDelayMs, shouldRetry } from '@/libs/query-policy'

/** 清掉這個位址的快取並重新判斷（剛註冊、剛解質押之後呼叫） */
export function refreshProviderIdentity(queryClient: QueryClient, scope: DeploymentScope, address: string): void {
  clearCachedIdentity(sessionStorageOrNull(), scope.chainId, address)
  void queryClient.invalidateQueries({ queryKey: queryKeys.providerIdentity(scope, address) })
}

export function useProviderIdentity(enabled = true): { lookup: ProviderLookup; refresh: () => void } {
  const queryClient = useQueryClient()
  const wallet = useActiveWallet()
  const { environment } = useEnvironment()
  const scope = environment.status === 'ready' ? environment.scope : null
  const address = wallet.status === 'connected' ? wallet.address : null
  const key = enabled && scope && address ? queryKeys.providerIdentity(scope, address) : null

  const query = useQuery<ProviderIdentity>({
    queryKey: key ?? DISABLED_KEY,
    enabled: key !== null,
    // 不輪詢；過了這段時間在換頁或回到分頁時才會再確認，而 queryFn 會先看 sessionStorage 的快取，所以多半不會真的送出請求
    staleTime: NONE_TTL_MS,
    retry: shouldRetry,
    retryDelay: retryDelayMs,
    queryFn: async ({ signal }) => {
      if (!scope || !address) throw new Error('provider identity: no account')
      const storage = sessionStorageOrNull()
      const cached = readCachedIdentity(storage, scope.chainId, address, Date.now())
      if (cached) return cached
      const identity = await lookupProviderIdentity(() => fetchProviderProfile(address, { signal }))
      writeCachedIdentity(storage, scope.chainId, address, identity, Date.now())
      return identity
    },
  })

  const refresh = useCallback(() => {
    if (scope && address) refreshProviderIdentity(queryClient, scope, address)
  }, [queryClient, scope, address])

  let lookup: ProviderLookup
  if (!enabled) lookup = 'unknown'
  else if (wallet.status === 'loading') lookup = 'loading'
  else if (!address) lookup = 'unknown'
  else if (environment.status === 'loading') lookup = 'loading'
  else if (!scope) lookup = 'unknown'
  else if (key !== null && query.data !== undefined) lookup = query.data
  else if (query.status === 'error') lookup = 'unknown'
  else lookup = 'loading'

  return { lookup, refresh }
}
