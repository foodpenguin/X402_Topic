'use client'
import { getLang, t } from '@/libs/i18n'

/**
 * 憑證資料表（版面圖鑑 P02）：狀態篩選在上、有欄名的表格在中、筆數與分頁在下。
 * 點一列（或用鍵盤 Enter）從右側抽屜看明細。排序只作用於目前這一頁（Gateway 依建立時間由新到舊分頁）。
 * 寬表格只在表格內水平捲動，不讓整頁溢出。
 */
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Ticket as TicketIcon } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { EmptyState, Pagination, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { CREDENTIAL_FILTERS, UsageBar, credentialTimeLabel, type CredentialRole } from '@/js/components/credentials/shared'
import type { Ticket, TicketList } from '@/libs/api/types'
import { onChainStatusInfo, ticketStatusInfo } from '@/libs/credentials'
import { parseAmount, shortAddress } from '@/libs/format'
import type { GatewayQuery } from '@/libs/hooks/useGatewayQueries'

type SortKey = 'cap' | 'time'
type SortState = { key: SortKey; dir: 'asc' | 'desc' } | null

function compare(a: Ticket, b: Ticket, key: SortKey, nowSec: number): number {
  if (key === 'cap') {
    const x = parseAmount(a.maxCapAmount) ?? BigInt(0)
    const y = parseAmount(b.maxCapAmount) ?? BigInt(0)
    return x === y ? 0 : x < y ? -1 : 1
  }
  return credentialTimeLabel(a, nowSec).sortKey - credentialTimeLabel(b, nowSec).sortKey
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className = '',
}: {
  label: string
  sortKey: SortKey
  sort: SortState
  onSort: (key: SortKey) => void
  className?: string
}) {
  const active = sort?.key === sortKey
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown
  return (
    <th scope="col" className={className} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="sort-button" onClick={() => onSort(sortKey)}>
        {label}
        <Icon size={12} aria-hidden className={active ? 'text-ink' : 'text-text-muted/70'} />
      </button>
    </th>
  )
}

export default function CredentialTable({
  role,
  query,
  onPageChange,
  filter,
  onFilterChange,
  nowSec,
  selectedId,
  onSelect,
  idleMessage,
  waiting,
  title,
  description,
  headerAction,
  showPagination = true,
}: {
  role: CredentialRole
  query: GatewayQuery<TicketList>
  onPageChange?: (page: number) => void
  filter?: string
  onFilterChange?: (value: string) => void
  nowSec: number
  selectedId: string | null
  onSelect: (ticket: Ticket) => void
  idleMessage: string
  waiting: boolean
  title: string
  description?: string
  headerAction?: ReactNode
  showPagination?: boolean
}) {
  const view = query.view
  const list = view.state === 'ready' ? view.data : null
  const [sort, setSort] = useState<SortState>(null)

  const rows = useMemo(() => {
    if (!list) return []
    if (!sort) return list.data
    const sorted = [...list.data].sort((a, b) => compare(a, b, sort.key, nowSec))
    return sort.dir === 'asc' ? sorted : sorted.reverse()
  }, [list, sort, nowSec])

  const onSort = (key: SortKey) =>
    setSort((s) => (s?.key !== key ? { key, dir: 'desc' } : s.dir === 'desc' ? { key, dir: 'asc' } : null))

  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, ticket: Ticket) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSelect(ticket)
    }
  }

  const counterpartyLabel = role === 'user' ? t("供應商") : t("付款人")

  return (
    <section className="card overflow-hidden" aria-label={title}>
      <div className="card-header flex-wrap">
        <div className="min-w-0">
          <h2 className="card-title">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-text-muted">{description}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onFilterChange && (
            <div className="segmented" role="group" aria-label={t("依狀態篩選")}>
              {CREDENTIAL_FILTERS.map((option) => (
                <button key={option.value} type="button" aria-pressed={filter === option.value} onClick={() => onFilterChange(option.value)}>
                  {option.label}
                </button>
              ))}
            </div>
          )}
          {headerAction}
        </div>
      </div>

      {(view.state === 'loading' || (view.state === 'idle' && waiting)) && (
        <div aria-busy="true" className="divide-y-2 divide-dashed divide-line">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex h-12 items-center gap-4 px-5">
              <span className="skeleton h-5 w-16" />
              <span className="skeleton h-4 flex-1" />
              <span className="skeleton h-4 w-20" />
              <span className="skeleton h-4 w-24" />
            </div>
          ))}
        </div>
      )}

      {view.state === 'idle' && !waiting && <EmptyState icon={<TicketIcon size={18} />} title={idleMessage} />}

      {view.state === 'error' && (
        <div className="px-5 py-6">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}

      {list && list.data.length === 0 && (
        <EmptyState icon={<TicketIcon size={18} />} title={filter ? t("沒有符合條件的憑證") : t("還沒有任何憑證")} />
      )}

      {list && rows.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col" className="w-28">{t("狀態")}</th>
                <th scope="col">{counterpartyLabel}</th>
                <SortHeader label={t("上限")} sortKey="cap" sort={sort} onSort={onSort} className="w-32" />
                <th scope="col" className="w-32">{t("用量")}</th>
                <SortHeader label={t("時間")} sortKey="time" sort={sort} onSort={onSort} className="w-40" />
                <th scope="col" className="w-28">{t("上鏈")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((ticket) => {
                const status = ticketStatusInfo(ticket.status)
                const onChain = onChainStatusInfo(ticket)
                const counterparty = role === 'user' ? ticket.providerAddress : ticket.userAddress
                const selected = selectedId === ticket.macaroonId
                return (
                  <tr
                    key={ticket.macaroonId}
                    tabIndex={0}
                    aria-selected={selected}
                    onClick={() => onSelect(ticket)}
                    onKeyDown={(event) => onRowKey(event, ticket)}
                    className="focus-visible:bg-surface-subtle focus-visible:shadow-none"
                  >
                    <td>
                      <StatusBadge tone={status.tone} title={status.hint}>
                        {status.label}
                      </StatusBadge>
                    </td>
                    <td>
                      <span className="flex min-w-0 items-center gap-2">
                        <AddressAvatar address={counterparty} size={18} />
                        <span className="truncate font-mono text-[0.8125rem] text-ink" title={counterparty}>
                          {shortAddress(counterparty)}
                        </span>
                        {ticket.conflict && <AlertTriangle size={14} className="shrink-0 text-red-600" aria-label={t("金額衝突")} />}
                      </span>
                    </td>
                    <td className="font-medium text-ink">
                      <Usdc value={ticket.maxCapAmount} unit={false} />
                    </td>
                    <td>
                      <UsageBar ticket={ticket} />
                    </td>
                    <td className="whitespace-nowrap text-xs text-text-muted">{credentialTimeLabel(ticket, nowSec).text}</td>
                    <td>
                      <StatusBadge tone={onChain.tone} title={onChain.hint}>
                        {onChain.label}
                      </StatusBadge>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {list && showPagination && onPageChange && (
        <Pagination
          page={list.pagination.page}
          totalPages={list.pagination.totalPages}
          totalItems={list.pagination.totalItems}
          onChange={onPageChange}
          disabled={view.state === 'ready' && view.refreshing}
        />
      )}
      {list && showPagination && list.pagination.totalPages <= 1 && list.data.length > 0 && (
        <p className="border-t-2 border-dashed border-line px-5 py-2.5 text-xs text-text-muted">{t("共 {0} 筆", list.pagination.totalItems.toLocaleString(getLang()))}</p>
      )}
      {view.state === 'ready' && view.stale && (
        <div className="border-t-2 border-dashed border-line px-5 py-2">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}
      {onPageChange && list && list.pagination.page > 1 && list.data.length === 0 && (
        <div className="border-t-2 border-dashed border-line px-5 py-3">
          <button type="button" className="btn-secondary btn-sm" onClick={() => onPageChange(1)}>
            {t("回到第一頁")}</button>
        </div>
      )}
    </section>
  )
}
