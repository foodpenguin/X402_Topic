'use client'
import { t } from '@/libs/i18n'

/**
 * 鏈上活動時間軸（GET /user/{addr}/transactions）。
 * 只列出已由 Indexer 鏡像的鏈上事件：入金、逐筆結算、出金、Exit。
 * 鏈下的圈存與回報不在這裡（它們在憑證清單）。
 */
import { ArrowDownLeft, ArrowUpRight, Activity, Minus } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { EmptyState, Pagination, StatusBadge, TxHashLink } from '@/js/components/ui/primitives'
import type { ChainTxList } from '@/libs/api/types'
import { describeTx, relativeTime, txStatusInfo } from '@/libs/credentials'
import { dateFromIso, formatBlock, formatDateTime, formatUsdc, shortAddress } from '@/libs/format'
import type { GatewayQuery } from '@/libs/hooks/useGatewayQueries'

const icon = {
  in: <ArrowDownLeft size={14} aria-hidden />,
  out: <ArrowUpRight size={14} aria-hidden />,
  none: <Minus size={14} aria-hidden />,
}

const iconClass = {
  in: 'bg-sage text-ink',
  out: 'bg-brand-soft text-ember-deep',
  none: 'bg-surface-muted text-text-muted',
}

/** 收據捲紙：每筆左側一條色條（入帳鼠尾草、出帳橘、其他萬壽菊）；深色模式另加同色系的淡外框（--row-tint） */
const RECEIPT_BAR = {
  in: 'shadow-[inset_4px_0_0_rgb(var(--c-sage)),inset_0_0_0_1px_rgb(var(--c-sage)/var(--row-tint))]',
  out: 'shadow-[inset_4px_0_0_rgb(var(--c-brand)),inset_0_0_0_1px_rgb(var(--c-brand)/var(--row-tint))]',
  none: 'shadow-[inset_4px_0_0_rgb(var(--c-marigold)),inset_0_0_0_1px_rgb(var(--c-marigold)/var(--row-tint))]',
}

export default function ActivityTimeline({
  query,
  address,
  page,
  onPageChange,
  nowSec,
  explorer,
  idleMessage,
  waiting,
}: {
  query: GatewayQuery<ChainTxList>
  address: string | null
  page: number
  onPageChange: (page: number) => void
  nowSec: number
  explorer: string | null
  idleMessage: string
  waiting: boolean
}) {
  const view = query.view
  const list = view.state === 'ready' ? view.data : null

  return (
    <section className="card overflow-hidden" aria-labelledby="activity-title">
      <div className="card-header">
        <div>
          <h2 id="activity-title" className="card-title">
            {t("鏈上活動")}</h2>
        </div>
      </div>

      {(view.state === 'loading' || (view.state === 'idle' && waiting)) && (
        <div className="space-y-4 px-5 py-5" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex gap-3">
              <span className="skeleton h-7 w-7 rounded-full" />
              <span className="flex-1 space-y-2">
                <span className="skeleton block h-4 w-2/3" />
                <span className="skeleton block h-3 w-1/3" />
              </span>
            </div>
          ))}
        </div>
      )}

      {view.state === 'idle' && !waiting && <EmptyState icon={<Activity size={18} />} title={idleMessage} />}

      {view.state === 'error' && (
        <div className="px-5 py-6">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}

      {list && list.data.length === 0 && (
        <EmptyState icon={<Activity size={18} />} title={t("還沒有鏈上活動")} />
      )}

      {list && list.data.length > 0 && address && (
        <ol className="relative space-y-2.5 px-5 py-4">
          {list.data.map((tx, index) => {
            const info = describeTx(tx, address)
            const status = txStatusInfo(tx.status)
            const date = dateFromIso(tx.createdAt)
            const ts = date ? Math.floor(date.getTime() / 1000) : null
            return (
              <li key={tx.id} className={`relative flex gap-3 rounded-[12px] bg-surface-subtle px-3.5 py-3 ${RECEIPT_BAR[info.direction]}`}>
                <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${iconClass[info.direction]}`}>
                  {icon[info.direction]}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="text-sm font-medium text-ink">{info.label}</p>
                    <p
                      className={`shrink-0 font-mono text-sm font-bold tabular-nums ${
                        info.direction === 'in' ? 'text-emerald-700' : 'text-ink'
                      }`}
                    >
                      {info.direction === 'in' ? '+' : info.direction === 'out' ? '−' : ''}
                      {formatUsdc(info.amount) ?? '—'}
                      <span className="ml-1 text-xs font-normal text-text-muted">USDC</span>
                    </p>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
                    <span title={formatDateTime(date) ?? undefined}>
                      {ts !== null ? relativeTime(ts, nowSec) ?? formatDateTime(date) : '—'}
                    </span>
                    {info.counterparty && <span className="font-mono">{shortAddress(info.counterparty)}</span>}
                    {tx.blockNumber !== null && <span>{t("區塊")} {formatBlock(tx.blockNumber)}</span>}
                    <TxHashLink hash={tx.txHash} explorer={explorer} />
                    {tx.status !== 'SUCCESS' && (
                      <StatusBadge tone={status.tone} title={status.hint}>
                        {status.label}
                      </StatusBadge>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
      )}

      {list && (
        <Pagination
          page={list.pagination.page}
          totalPages={list.pagination.totalPages}
          totalItems={list.pagination.totalItems}
          onChange={onPageChange}
          disabled={view.state === 'ready' && view.refreshing}
        />
      )}
      {view.state === 'ready' && view.stale && (
        <div className="border-t-2 border-dashed border-line px-5 py-2">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}
      {page > 1 && list && list.data.length === 0 && (
        <div className="border-t-2 border-dashed border-line px-5 py-3">
          <button type="button" className="btn-secondary btn-sm" onClick={() => onPageChange(1)}>
            {t("回到第一頁")}</button>
        </div>
      )}
    </section>
  )
}
