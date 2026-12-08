/**
 * 把 React Query 的查詢狀態收斂成畫面使用的五種狀態。純函式，可直接以 node 測試。
 *
 *   idle     尚未具備查詢條件（未登入、環境未就緒），沒有送出請求
 *   loading  第一次載入中，沒有任何可顯示的資料
 *   ready    有資料。`stale=true` 表示最近一次更新失敗，畫面上的是舊資料，必須標示為過期
 *   error    沒有資料且請求失敗
 *
 * 合法的 0 與「沒有資料」在這裡就分開：只有 ready 才有 data，其餘狀態畫面一律不顯示數字。
 */
import { isRateLimited, toApiError, type ApiError } from './api/errors'

export interface QuerySnapshot<T> {
  /** React Query 的 status */
  status: 'pending' | 'error' | 'success'
  /** React Query 的 fetchStatus */
  fetchStatus: 'fetching' | 'paused' | 'idle'
  data: T | undefined
  error: unknown
  /** 本輪請求中最近一次失敗的原因（重試期間可見）。 */
  failureReason: unknown
  dataUpdatedAt: number
  /** 查詢的鍵是否就是呼叫端此刻要的鍵（未具備條件時為 false）。 */
  enabled: boolean
}

export type DataView<T> =
  | { state: 'idle' }
  | { state: 'loading'; rateLimited: ApiError | null }
  | {
      state: 'ready'
      data: T
      stale: boolean
      error: ApiError | null
      updatedAt: number
      refreshing: boolean
    }
  | { state: 'error'; error: ApiError; retrying: boolean }

export function toDataView<T>(snapshot: QuerySnapshot<T>): DataView<T> {
  if (!snapshot.enabled) return { state: 'idle' }

  const fetching = snapshot.fetchStatus === 'fetching'

  if (snapshot.data !== undefined) {
    const error = snapshot.status === 'error' ? toApiError(snapshot.error) : null
    return {
      state: 'ready',
      data: snapshot.data,
      stale: error !== null,
      error,
      updatedAt: snapshot.dataUpdatedAt,
      refreshing: fetching,
    }
  }

  if (snapshot.status === 'error') {
    return { state: 'error', error: toApiError(snapshot.error), retrying: fetching }
  }

  const reason = snapshot.failureReason
  return { state: 'loading', rateLimited: isRateLimited(reason) ? toApiError(reason) : null }
}

// ── 供應商頁的選取──────────────────────────────────────────────────

const PROVIDER_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

export type ProviderSelection =
  /** 顯示這個地址（不在已載入的清單中時，由詳情直接查 `/providers/{address}`） */
  | { kind: 'address'; address: string; inList: boolean }
  /** 分享連結的 `?p=` 不是合法地址：顯示「找不到這個供應商」，不改顯示其他供應商 */
  | { kind: 'not-found'; requested: string }
  | { kind: 'none' }

/**
 * 決定右側要顯示哪個供應商。有 `?p=` 時一律以它為準：清單只載入第一頁，分享的供應商可能不在其中；
 * 絕不默默改顯示清單第一筆（那會讓分享連結開到「另一個」供應商）。沒有 `?p=` 時預設清單（篩選後）的第一筆。
 */
export function resolveProviderSelection(requested: string | null | undefined, listed: readonly string[] | null, firstFiltered: string | null): ProviderSelection {
  const raw = typeof requested === 'string' ? requested.trim() : ''
  if (raw !== '') {
    if (!PROVIDER_ADDRESS_RE.test(raw)) return { kind: 'not-found', requested: raw }
    const wanted = raw.toLowerCase()
    const match = listed?.find((address) => address.toLowerCase() === wanted)
    return { kind: 'address', address: match ?? raw, inList: match !== undefined }
  }
  return firstFiltered ? { kind: 'address', address: firstFiltered, inList: true } : { kind: 'none' }
}
