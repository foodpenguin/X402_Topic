'use client'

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
  in: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  out: 'bg-surface-muted text-text-secondary ring-line',
  none: 'bg-surface-muted text-text-muted ring-line',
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
            鏈上活動
          </h2>
          <p className="mt-0.5 text-xs text-text-muted">入金、結算、出金與 Exit；達到 safe finality 後才會列出。</p>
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
        <EmptyState icon={<Activity size={18} />} title="還沒有鏈上活動">
          入金到 Vault 後，第一筆紀錄會在區塊達到 safe finality 後出現。
        </EmptyState>
      )}

      {list && list.data.length > 0 && address && (
        <ol className="relative px-5 py-4">
          {list.data.map((tx, index) => {
            const info = describeTx(tx, address)
            const status = txStatusInfo(tx.status)
            const date = dateFromIso(tx.createdAt)
            const ts = date ? Math.floor(date.getTime() / 1000) : null
            const last = index === list.data.length - 1
            return (
              <li key={tx.id} className="relative flex gap-3 pb-5 last:pb-0">
                {!last && <span className="absolute left-[13px] top-8 bottom-0 w-px bg-line" aria-hidden />}
                <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ring-1 ${iconClass[info.direction]}`}>
                  {icon[info.direction]}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="text-sm font-medium text-ink">{info.label}</p>
                    <p
                      className={`shrink-0 text-sm font-medium tabular-nums ${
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
                    {tx.blockNumber !== null && <span>區塊 {formatBlock(tx.blockNumber)}</span>}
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
        <div className="border-t border-line px-5 py-2">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}
      {page > 1 && list && list.data.length === 0 && (
        <div className="border-t border-line px-5 py-3">
          <button type="button" className="btn-secondary btn-sm" onClick={() => onPageChange(1)}>
            回到第一頁
          </button>
        </div>
      )}
    </section>
  )
}
