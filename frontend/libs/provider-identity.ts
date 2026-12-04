import { isProviderNotRegistered } from '@/libs/api/errors'

/**
 * 目前錢包位址是不是供應商：依 Gateway 的鏡像（GET /providers/{address}）判斷，不讀鏈。
 * 這只決定側欄與主控台入口要顯示什麼，不是權限控管；供應商頁面仍可用網址直接進入，資料權限由簽名決定。
 *
 * 結果只存在 sessionStorage（以 chainId 與位址為鍵），換頁與重新整理時直接沿用，不再為同一個位址重複請求。
 * 錯誤（Gateway 無法連線、限流等）不快取：不知道就是不知道，不能當成「不是供應商」。
 */

/** provider：Gateway 找得到這個位址（任何狀態，含冷卻中與已停用）；none：Gateway 回「未註冊」 */
export type ProviderIdentity = 'provider' | 'none'
/** 查詢進行中（loading）或失敗（unknown）時沒有結論 */
export type ProviderLookup = ProviderIdentity | 'loading' | 'unknown'

/** 已是供應商的結果可以放久一點；「不是供應商」只放一分鐘，剛註冊完（Indexer 同步後）才不會久久看不到供應商選單 */
export const PROVIDER_TTL_MS = 10 * 60_000
export const NONE_TTL_MS = 60_000

/** sessionStorage 的最小介面 */
export type SessionStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function sessionStorageOrNull(): SessionStorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

export function providerIdentityKey(chainId: number, address: string): string {
  return `settle402:provider-identity:${chainId}:${address.toLowerCase()}`
}

/** 讀快取：格式不對、已過期、時間在未來（時鐘被調整）都視為沒有 */
export function readCachedIdentity(storage: SessionStorageLike | null, chainId: number, address: string, nowMs: number): ProviderIdentity | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(providerIdentityKey(chainId, address))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return null
    const { status, at } = parsed as { status?: unknown; at?: unknown }
    if ((status !== 'provider' && status !== 'none') || typeof at !== 'number' || !Number.isFinite(at)) return null
    const age = nowMs - at
    if (age < 0 || age >= (status === 'provider' ? PROVIDER_TTL_MS : NONE_TTL_MS)) return null
    return status
  } catch {
    return null
  }
}

export function writeCachedIdentity(storage: SessionStorageLike | null, chainId: number, address: string, identity: ProviderIdentity, nowMs: number): void {
  if (!storage) return
  try {
    storage.setItem(providerIdentityKey(chainId, address), JSON.stringify({ status: identity, at: nowMs }))
  } catch {
    // 無法儲存只是下次再問一次 Gateway
  }
}

export function clearCachedIdentity(storage: SessionStorageLike | null, chainId: number, address: string): void {
  if (!storage) return
  try {
    storage.removeItem(providerIdentityKey(chainId, address))
  } catch {
    // 同上
  }
}

/**
 * 以一次 Gateway 查詢的結果決定身分：成功＝供應商；404 且錯誤碼是「未註冊」＝不是供應商；
 * 其他錯誤（API 位址設錯也會 404，但錯誤碼不同）拋出，不下結論。
 */
export async function lookupProviderIdentity(fetchProfile: () => Promise<unknown>): Promise<ProviderIdentity> {
  try {
    await fetchProfile()
    return 'provider'
  } catch (error) {
    if (isProviderNotRegistered(error)) return 'none'
    throw error
  }
}
