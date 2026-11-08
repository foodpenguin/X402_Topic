/**
 * 輪詢、重試與 429 退避規則（TASK-FE-A3）。本檔只依賴 errors.ts，可直接以 node 測試。
 *
 * 請求預算（Gateway 限流：每地址或每 IP 每 60 秒 balance 30、macaroons 30、providers 30、meta 60）：
 *
 *   使用者 dashboard：balance 4 次/分 ＋ macaroons 4 次/分 ＋ meta 1 次/分
 *   Provider dashboard：provider balance 4 次/分 ＋ profile 1 次/分 ＋ meta 1 次/分
 *   Provider 清單：providers 1 次/分 ＋ meta 1 次/分
 *
 * 每次查詢最多重試 MAX_RETRIES 次，所以持續失敗時的上限是正常值的 (1 + MAX_RETRIES) 倍，
 * 即單一端點最多 12 次/分，仍低於限流值。分頁隱藏時輪詢暫停（refetchIntervalInBackground=false）。
 * HTTP client 本身不重試，重試只發生在這一層。
 */
import { isApiError, isRateLimited } from './api/errors'

export const POLL_INTERVAL_MS = {
  balance: 15_000,
  macaroonCount: 15_000,
  // 清單：資料隨每小時結算與 Indexer 同步而變化，30 秒已足夠（每個端點 2 次/分）
  macaroonList: 30_000,
  transactions: 30_000,
  providerProfile: 60_000,
  providers: 60_000,
  meta: 60_000,
  crossChainConfig: 30_000,
  // 入金進行中才輪詢；完成後停止（見 useCrossChainDeposit）。Gateway 對 crosschain_read 的上限是 120 次/分
  crossChainDeposit: 4_000,
  crossChainDeposits: 20_000,
  // 資金操作與爭議：狀態以分鐘、小時為單位變化（Exit 挑戰期、爭議證據期）
  exits: 30_000,
  disputes: 30_000,
  settlement: 30_000,
  featureConfig: 120_000,
  // 代送請求在進行中才需要較密的更新；完成後由呼叫端停止
  relayRequest: 4_000,
  // 代送紀錄：有未完成的請求時每 10 秒，否則每 60 秒（FE-REQ-06）
  relayListActive: 10_000,
  relayListIdle: 60_000,
  chainRead: 30_000,
} as const

/** 同一份資料在這段時間內被多個元件要求時不重複送出請求。 */
export const STALE_TIME_MS = 5_000

export const MAX_RETRIES = 2

/** 429 的等待超過這個秒數就不在原查詢內等待重試，交給下一次輪詢（屆時仍會遵守 Retry-After）。 */
const RATE_LIMIT_INLINE_RETRY_MAX_SEC = 30
const RATE_LIMIT_DEFAULT_WAIT_SEC = 5
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 8_000

/**
 * 是否重試。`failureCount` 是已失敗次數（第一次失敗時為 0，與 React Query 的 retry 回呼一致）。
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_RETRIES) return false
  if (!isApiError(error)) return false
  switch (error.kind) {
    case 'aborted':
    case 'config':
    case 'invalid_response':
      return false
    case 'timeout':
      // 已經等了 10 秒；立刻再等兩輪會讓畫面卡在載入中超過 30 秒。
      // 直接顯示逾時，交給下一次輪詢或使用者手動重試。
      return false
    case 'network':
      return true
    case 'http': {
      const status = error.status ?? 0
      if (status === 429) {
        return (error.retryAfterSec ?? RATE_LIMIT_DEFAULT_WAIT_SEC) <= RATE_LIMIT_INLINE_RETRY_MAX_SEC
      }
      // 4xx（含 404 未註冊）是確定的結果，重試沒有意義。
      return status >= 500
    }
  }
}

/** 重試前等待的毫秒數。`attemptIndex` 從 0 開始。 */
export function retryDelayMs(attemptIndex: number, error: unknown): number {
  if (isRateLimited(error) && isApiError(error)) {
    return (error.retryAfterSec ?? RATE_LIMIT_DEFAULT_WAIT_SEC) * 1000
  }
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(attemptIndex, 0), BACKOFF_MAX_MS)
}

/**
 * `/meta` 的查詢設定。retryOnMount 必須是 false：Gateway 停機時查詢處於「出錯且沒有資料」，
 * 預設行為是每個新掛載的元件都重新請求，狀態跳回載入中。依環境狀態才顯示、自己又讀環境狀態的元件
 * （例如爭議頁的離線面板）會因此不斷掛載與卸載，畫面用不了，還會持續對 Gateway 發請求。
 * 恢復連線靠輪詢、視窗取得焦點與手動重試。
 */
export const META_QUERY_POLICY = { retry: shouldRetry, retryDelay: retryDelayMs, retryOnMount: false } as const

/**
 * 下一次輪詢的間隔。上一次結果是 429 時，間隔至少為 Retry-After，避免在被限流期間繼續打。
 */
export function pollIntervalMs(baseMs: number, lastError: unknown): number {
  if (isRateLimited(lastError) && isApiError(lastError)) {
    const waitMs = (lastError.retryAfterSec ?? RATE_LIMIT_DEFAULT_WAIT_SEC) * 1000
    return Math.max(baseMs, waitMs)
  }
  return baseMs
}
