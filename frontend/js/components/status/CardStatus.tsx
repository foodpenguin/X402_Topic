'use client'
/** 卡片內查詢狀態的小字（失敗、過期、限流）。 */
import { t } from '@/libs/i18n'
import { TextButton } from '@/js/components/status/Notice'
import { dataText, envText } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import type { DataView } from '@/libs/data-view'
import { formatTime } from '@/libs/format'

/**
 * 查詢的失敗／過期／限流提示與重試按鈕。
 * - error：沒有資料且請求失敗 → 訊息、重試、Request ID
 * - ready 且 stale：有舊資料但最近一次更新失敗 → 標示為過期，附最後成功時間
 * - loading 且被限流：說明正在等待
 */
export function QueryFootnote<T>({ view, retry }: { view: DataView<T>; retry: () => void }) {
  if (view.state === 'error') {
    return (
      <div className="mt-3 text-xs text-red-700 space-y-1" role="alert">
        <p>
          {describeApiError(view.error)}{' '}
          <TextButton onClick={retry} disabled={view.retrying}>
            {view.retrying ? envText.retrying : envText.retry}
          </TextButton>
        </p>
        {view.error.requestId && <p className="opacity-80 break-all">{envText.requestId(view.error.requestId)}</p>}
      </div>
    )
  }
  if (view.state === 'ready' && view.stale) {
    return (
      <div className="mt-3 text-xs text-amber-700 space-y-1" role="status">
        <p>
          {dataText.staleSince(formatTime(new Date(view.updatedAt)) ?? '—')}
          {view.error ? t("（{0}）", describeApiError(view.error)) : ''}{' '}
          <TextButton onClick={retry} disabled={view.refreshing}>
            {view.refreshing ? envText.retrying : envText.retry}
          </TextButton>
        </p>
        {view.error?.requestId && <p className="opacity-80 break-all">{envText.requestId(view.error.requestId)}</p>}
      </div>
    )
  }
  if (view.state === 'loading' && view.rateLimited) {
    return (
      <p className="mt-3 text-xs text-amber-700" role="status">
        {describeApiError(view.rateLimited)}
      </p>
    )
  }
  return null
}
