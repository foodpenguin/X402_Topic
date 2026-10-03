/**
 * 本階段使用的 Gateway 讀取端點（TASK-FE-A3）。皆為公開 GET，不帶認證。
 * 路徑與欄位以 Backend/docs/API_v3_Frontend_Contract.md 為準。
 */
import { apiGet, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import type { Meta, ProviderBalance, ProviderList, ProviderProfile, UserBalance } from './types'
import {
  isAddress,
  parseMacaroonCount,
  parseMeta,
  parseProviderBalance,
  parseProviderList,
  parseProviderProfile,
  parseUserBalance,
} from './validate'

type FetchOptions = Omit<ApiGetOptions, 'query'>

/** 地址格式不對就不送出請求（省一次限流額度，也避免把任意字串拼進路徑）。 */
function requireAddress(address: string): string {
  if (!isAddress(address)) {
    throw new ApiError({ kind: 'config', message: '地址格式錯誤，請求未送出' })
  }
  return address
}

export async function fetchMeta(options: FetchOptions = {}): Promise<Meta> {
  const { body, requestId } = await apiGet('/meta', options)
  return parseMeta(body, requestId)
}

export async function fetchUserBalance(address: string, options: FetchOptions = {}): Promise<UserBalance> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/balance`, options)
  return parseUserBalance(body, requestId)
}

/** 憑證總數：只取分頁資訊，`pageSize=1`。 */
export async function fetchUserMacaroonCount(address: string, options: FetchOptions = {}): Promise<number> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/macaroons`, {
    ...options,
    query: { page: 1, pageSize: 1 },
  })
  return parseMacaroonCount(body, requestId)
}

export async function fetchProviders(
  page: number,
  pageSize: number,
  options: FetchOptions = {}
): Promise<ProviderList> {
  const { body, requestId } = await apiGet('/providers', { ...options, query: { page, pageSize } })
  return parseProviderList(body, requestId)
}

/** 未註冊時 Gateway 回 404 + code 40402（以 errors.ts 的 isProviderNotRegistered 判斷）。 */
export async function fetchProviderProfile(address: string, options: FetchOptions = {}): Promise<ProviderProfile> {
  const { body, requestId } = await apiGet(`/providers/${requireAddress(address)}`, options)
  return parseProviderProfile(body, requestId)
}

export async function fetchProviderBalance(address: string, options: FetchOptions = {}): Promise<ProviderBalance> {
  const { body, requestId } = await apiGet(`/provider/${requireAddress(address)}/balance`, options)
  return parseProviderBalance(body, requestId)
}
