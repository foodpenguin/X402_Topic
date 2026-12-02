'use client'
import { t } from '@/libs/i18n'

/**
 * 待簽付款清單（規劃第 7 節第 5 點）：Claude 提出、等你用錢包簽名核准的請求。
 * 這裡只讀：打開清單不會鎖定任何請求；要處理哪一筆，點進去（/approvals?id=）才會在詳情頁決定。
 * 清單每 15 秒更新一次（頁面在前景時）。手機寬度用卡片列，不用橫向捲動的表格。
 */
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ChevronRight, Inbox } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { EmptyState, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import type { ApprovalView, ApprovalsApi } from '@/libs/agent-approvals'
import { secondsRemaining, statusLabel } from '@/libs/agent-approval-flow'
import type { Tone } from '@/libs/credentials'
import { formatDateTime } from '@/libs/format'
import { useAgentLoad } from '@/libs/hooks/useAgentService'
import { useNowSec } from '@/libs/hooks/useNow'

const REFRESH_MS = 15_000

export function statusTone(status: ApprovalView['status']): Tone {
  switch (status) {
    case 'PENDING':
      return 'warning'
    case 'DEVICE_LOCKED':
    case 'PREPARED':
    case 'CREDENTIAL_ISSUED':
    case 'EXECUTING':
      return 'info'
    case 'DONE':
      return 'success'
    case 'FAILED':
      return 'danger'
    case 'UNKNOWN':
      return 'warning'
    default:
      return 'neutral'
  }
}

export function kindLabel(kind: ApprovalView['kind']): string {
  return kind === 'exact' ? t("exact（錢包直接付款）") : t("settle402-batch（Vault 圈存）")
}

/** 倒數：mm:ss（超過一小時顯示 h:mm:ss） */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`
}

function Row({ view, nowSec }: { view: ApprovalView; nowSec: number }) {
  const left = secondsRemaining(view, nowSec * 1000)
  const open = view.status !== 'DONE' && view.status !== 'FAILED' && view.status !== 'UNKNOWN' && view.status !== 'EXPIRED' && view.status !== 'REJECTED'
  return (
    <li>
      <Link
        href={`/approvals?id=${encodeURIComponent(view.id)}`}
        className="flex items-start gap-3 px-5 py-4 transition-colors hover:bg-surface-muted focus-visible:bg-surface-muted"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={statusTone(view.status)}>{statusLabel(view.status)}</StatusBadge>
            <span className="text-xs text-text-muted">{kindLabel(view.kind)}</span>
            {view.strict && <span className="text-xs text-text-muted">{t("嚴格（只試一次）")}</span>}
          </div>
          {/* 主機與路徑是外部文字：只當資料顯示，不做成連結 */}
          <p className="break-all text-sm font-medium text-ink">
            {view.endpointHost || view.endpointUrl}
            <span className="ml-2 font-mono text-xs font-normal text-text-muted">
              {view.method} {view.path}
            </span>
          </p>
          <p className="text-sm text-text-secondary">
            {t("單次價格")} <Usdc value={view.pricePerCall} />
            {view.kind === 'settle402' && !view.strict && (
              <>
                {' · '}
                {t("圈存上限（建議）")} <Usdc value={view.suggestedCap} />
              </>
            )}
          </p>
          <p className="text-xs text-text-muted">
            {t("提出時間 {0}", formatDateTime(new Date(view.createdAtMs)) ?? '—')}
            {open && (
              <>
                {' · '}
                <span className={left <= 60 ? 'font-semibold text-red-700' : ''}>{left > 0 ? t("{0} 後到期", formatCountdown(left)) : t("已到期")}</span>
              </>
            )}
          </p>
        </div>
        <ChevronRight size={18} className="mt-1 shrink-0 text-text-muted" aria-hidden />
      </Link>
    </li>
  )
}

export default function ApprovalList({ api, ownerKey }: { api: ApprovalsApi; ownerKey: string }) {
  const [scope, setScope] = useState<'open' | 'all'>('open')
  const list = useAgentLoad<ApprovalView[]>(() => api.list(scope), `approvals:${ownerKey}:${scope}`)
  const nowSec = useNowSec(1_000)
  const { reload } = list

  // 頁面在前景時定期更新（新的請求出現、別的裝置處理完）
  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') reload()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload])

  const rows = list.data ?? []

  return (
    <section className="card" aria-labelledby="approvals-list">
      <div className="card-header">
        <h2 id="approvals-list" className="card-title">
          {scope === 'open' ? t("等你處理的請求") : t("所有請求")}
        </h2>
        <div className="flex items-center gap-2">
          <div className="segmented" role="group" aria-label={t("清單範圍")}>
            <button type="button" aria-pressed={scope === 'open'} onClick={() => setScope('open')}>
              {t("進行中")}
            </button>
            <button type="button" aria-pressed={scope === 'all'} onClick={() => setScope('all')}>
              {t("全部")}
            </button>
          </div>
          <button type="button" className="btn-ghost btn-sm" onClick={reload} disabled={list.status === 'loading'}>
            {t("重新整理")}
          </button>
        </div>
      </div>
      {list.status === 'error' && (
        <div className="card-body">
          <Notice tone="error" title={t("無法載入待簽請求")} action={<button type="button" className="btn-secondary btn-sm" onClick={reload}>{t("重試")}</button>}>
            <p>{list.error}</p>
          </Notice>
        </div>
      )}
      {(list.status === 'idle' || list.status === 'loading') && rows.length === 0 && (
        <div className="card-body" aria-busy="true">
          <div className="skeleton h-20 w-full" />
          <span className="sr-only">{t("載入中")}</span>
        </div>
      )}
      {list.status === 'ready' && rows.length === 0 && (
        <EmptyState icon={<Inbox size={18} />} title={scope === 'open' ? t("目前沒有等你處理的請求") : t("還沒有任何請求")}>
          {t("Claude 透過連接器提出付款請求之後，會出現在這裡；有推播通知的話，也可以從通知直接點進來。")}
        </EmptyState>
      )}
      {rows.length > 0 && (
        <ul className="divide-y-2 divide-dashed divide-line">
          {rows.map((view) => (
            <Row key={view.id} view={view} nowSec={nowSec} />
          ))}
        </ul>
      )}
    </section>
  )
}
