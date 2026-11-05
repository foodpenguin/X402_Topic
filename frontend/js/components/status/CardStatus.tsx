'use client'
import { t } from '@/libs/i18n'

/**
 * 卡片內的數值與狀態小字（TASK-FE-A4、A6、A7）。
 * 沿用既有卡片的 className；這裡只決定「數字的位置要顯示什麼」。
 */
import { TextButton } from '@/js/components/status/Notice'
import { dataText, envText } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import type { DataView } from '@/libs/data-view'
import { formatTime } from '@/libs/format'

export type StatDisplay =
  /** 沒有資料可顯示（未登入、環境未就緒、未註冊、請求失敗）。 */
  | { kind: 'placeholder' }
  | { kind: 'loading' }
  /** 後端回報 null：值未知，不是 0。 */
  | { kind: 'unknown' }
  | { kind: 'value'; text: string }

/**
 * 由查詢狀態與取值函式決定顯示內容；`pick` 回傳 null 代表後端回報未知。
 * `waiting`：查詢條件還在準備中（登入服務或 meta 尚未就緒），此時 idle 顯示為載入中而不是「—」。
 */
export function statFromView<T>(
  view: DataView<T>,
  pick: (data: T) => string | null,
  waiting: boolean = false
): StatDisplay {
  switch (view.state) {
    case 'idle':
      return waiting ? { kind: 'loading' } : { kind: 'placeholder' }
    case 'error':
      return { kind: 'placeholder' }
    case 'loading':
      return { kind: 'loading' }
    case 'ready': {
      const text = pick(view.data)
      return text === null ? { kind: 'unknown' } : { kind: 'value', text }
    }
  }
}

export function StatValue({ display, className }: { display: StatDisplay; className: string }) {
  switch (display.kind) {
    case 'loading':
      return (
        <p className={className} aria-busy="true">
          <span className="inline-block h-8 w-28 rounded bg-surface-muted animate-pulse align-middle" />
          <span className="sr-only">{t("載入中")}</span>
        </p>
      )
    case 'unknown':
      return <p className="stat-number text-xl text-text-secondary">{dataText.unknown}</p>
    case 'placeholder':
      return <p className={className}>{dataText.placeholder}</p>
    case 'value':
      return <p className={className}>{display.text}</p>
  }
}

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
