import { t } from '@/libs/i18n'
/**
 * 本階段使用的 Gateway 讀取端點（TASK-FE-A3）。皆為公開 GET，不帶認證。
 * 路徑與欄位以 Backend/docs/API_v3_Frontend_Contract.md 為準。
 */
import { apiGet, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import type { ChainTxList, Meta, ProviderBalance, ProviderList, ProviderProfile, TicketList, UserBalance } from './types'
import {
  isAddress,
  parseChainTxList,
  parseTicketList,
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
    throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  }
  return address
}

/**
 * 同時記下取得的時間（請求送出與收到回應的中點），讓簽名時間戳能以 serverTime 校正本機時鐘偏差（F-3）。
 */
export async function fetchMeta(options: FetchOptions = {}): Promise<Meta> {
  const sentAt = Date.now()
  const { body, requestId } = await apiGet('/meta', options)
  const receivedAt = Date.now()
  return { ...parseMeta(body, requestId), fetchedAtMs: Math.round((sentAt + receivedAt) / 2) }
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

/** Gateway 的分頁上限（Gateway_interface.yaml：pageSize 1～100）。 */
export const MAX_PAGE_SIZE = 100

function pageQuery(page: number, pageSize: number): { page: number; pageSize: number } {
  return { page: Math.max(1, Math.floor(page)), pageSize: Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize))) }
}

/** 使用者的憑證；status 省略時列出全部已簽發的憑證。 */
export async function fetchUserMacaroons(
  address: string,
  args: { page: number; pageSize: number; status?: string },
  options: FetchOptions = {}
): Promise<TicketList> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/macaroons`, {
    ...options,
    query: { ...pageQuery(args.page, args.pageSize), status: args.status },
  })
  return parseTicketList(body, requestId)
}

/** 供應商收到的憑證。 */
export async function fetchProviderMacaroons(
  address: string,
  args: { page: number; pageSize: number },
  options: FetchOptions = {}
): Promise<TicketList> {
  const { body, requestId } = await apiGet(`/provider/${requireAddress(address)}/macaroons`, {
    ...options,
    query: pageQuery(args.page, args.pageSize),
  })
  return parseTicketList(body, requestId)
}

/** 帳戶的鏈上活動（入金、結算、出金、Exit；由 Indexer 鏡像）。 */
export async function fetchUserTransactions(
  address: string,
  args: { page: number; pageSize: number },
  options: FetchOptions = {}
): Promise<ChainTxList> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/transactions`, {
    ...options,
    query: pageQuery(args.page, args.pageSize),
  })
  return parseChainTxList(body, requestId)
}
