/**
 * 把 React Query 的查詢狀態收斂成畫面使用的五種狀態（TASK-FE-A4～A7）。純函式，可直接以 node 測試。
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
