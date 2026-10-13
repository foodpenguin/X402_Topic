'use client'

/**
 * 憑證清單（摺疊詳情）。使用者看「付給誰」，供應商看「誰付給我」。
 * 每列摘要：狀態、對方地址、上限、實際用量、時間；展開後顯示完整的結算資訊。
 * 資料：GET /user/{addr}/macaroons、GET /provider/{addr}/macaroons（規格 v3 §8 的狀態機）。
 */
import type { ReactNode } from 'react'
import { AlertTriangle, ChevronDown, Ticket as TicketIcon } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText, CopyButton, EmptyState, Pagination, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import type { Ticket, TicketList } from '@/libs/api/types'
import {
  credentialPhase,
  onChainStatusInfo,
  relativeTime,
  ticketStatusInfo,
  usagePercent,
  type TimeWindowParams,
} from '@/libs/credentials'
import { dateFromIso, dateFromUnixSeconds, formatDateTime, shortAddress } from '@/libs/format'
import type { GatewayQuery } from '@/libs/hooks/useGatewayQueries'

export type CredentialRole = 'user' | 'provider'

export const CREDENTIAL_FILTERS = [
  { value: '', label: '全部' },
  { value: 'LOCKED', label: '圈存中' },
  { value: 'SETTLED', label: '已結算' },
  { value: 'EXPIRED', label: '已釋放' },
] as const

function when(sec: number | null, nowSec: number): string {
  if (sec === null) return '—'
  return relativeTime(sec, nowSec) ?? formatDateTime(dateFromUnixSeconds(sec)) ?? '—'
}

function UsageBar({ ticket }: { ticket: Ticket }) {
  const percent = usagePercent(ticket)
  if (percent === null) {
    const text = ticket.status === 'LOCKED' ? '用量待回報' : ticket.status === 'EXPIRED' ? '未使用，已全額釋放' : '用量未知'
    return <span className="text-xs text-text-muted">{text}</span>
  }
  return (
    <span className="flex items-center gap-2" title={`實際用量占上限 ${percent}%`}>
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-surface-muted" aria-hidden>
        <span className="block h-full rounded-full bg-ink" style={{ width: `${percent}%` }} />
      </span>
      <span className="text-xs tabular-nums text-text-secondary">{percent}%</span>
    </span>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label">{label}</dt>
      <dd className="mt-0.5 text-sm text-ink">{children}</dd>
    </div>
  )
}

const PHASE_TEXT: Record<string, string> = {
  active: '使用中：到期前可向供應商呼叫服務',
  'report-grace': '回報寬限：供應商仍可回報用量',
  settling: '結算期：只能上鏈結算，不能再回報',
  closed: '已過結算期限：不能再結算',
}

function CredentialRow({
  ticket,
  role,
  nowSec,
  params,
  explorer,
}: {
  ticket: Ticket
  role: CredentialRole
  nowSec: number
  params: TimeWindowParams
  explorer: string | null
}) {
  const status = ticketStatusInfo(ticket.status)
  const onChain = onChainStatusInfo(ticket)
  const counterparty = role === 'user' ? ticket.providerAddress : ticket.userAddress
  const phase = credentialPhase(ticket, params, nowSec)
  const timeLabel =
    ticket.status === 'LOCKED' && ticket.expiresAt !== null
      ? ticket.expiresAt > nowSec
        ? `${when(ticket.expiresAt, nowSec)}到期`
        : `已到期 · ${when(ticket.expiresAt, nowSec)}`
      : ticket.status === 'EXPIRED' && ticket.settleDeadline !== null
        ? `釋放於 ${when(ticket.settleDeadline, nowSec)}`
        : ticket.settledAt !== null
          ? `結算於 ${when(ticket.settledAt, nowSec)}`
        : formatDateTime(dateFromIso(ticket.createdAt)) ?? '—'

  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer list-none grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 px-5 py-3.5 hover:bg-surface-subtle md:grid-cols-[7.5rem_minmax(0,1fr)_9rem_8rem_9rem_1rem] [&::-webkit-details-marker]:hidden">
          <span className="order-1 md:order-none">
            <StatusBadge tone={status.tone} title={status.hint}>
              {status.label}
            </StatusBadge>
          </span>
          <span className="order-3 col-span-2 flex min-w-0 items-center gap-2 md:order-none md:col-span-1">
            <AddressAvatar address={counterparty} size={18} />
            <span className="truncate font-mono text-[0.8125rem] text-ink" title={counterparty}>
              {shortAddress(counterparty)}
            </span>
            {ticket.conflict && <AlertTriangle size={14} className="shrink-0 text-red-600" aria-label="金額衝突" />}
          </span>
          <span className="order-2 text-right text-sm font-medium md:order-none md:text-left">
            <Usdc value={ticket.maxCapAmount} unit={false} />
            <span className="ml-1 text-xs font-normal text-text-muted">上限</span>
          </span>
          <span className="order-4 md:order-none">
            <UsageBar ticket={ticket} />
          </span>
          <span className="order-5 text-right text-xs text-text-muted md:order-none md:text-left">{timeLabel}</span>
          <ChevronDown
            size={16}
            className="order-6 hidden text-text-muted transition-transform group-open:rotate-180 md:block"
            aria-hidden
          />
        </summary>

        <div className="space-y-4 border-t border-line bg-surface-subtle px-5 py-4">
          {phase.key !== 'unknown' && (
            <p className="text-xs text-text-secondary">
              <span className="font-medium text-ink">目前階段</span>　{PHASE_TEXT[phase.key]}
              {'until' in phase && `（${when(phase.until, nowSec)}）`}
            </p>
          )}
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-4">
            <Field label={role === 'user' ? '供應商' : '付款人'}>
              <AddressText address={counterparty} />
            </Field>
            <Field label="上限">
              <Usdc value={ticket.maxCapAmount} />
            </Field>
            <Field label="實際用量">
              {ticket.actualAmount === null ? <span className="text-text-muted">尚未回報</span> : <Usdc value={ticket.actualAmount} />}
            </Field>
            <Field label="退回額度">
              {ticket.refundedAmount === null ? <span className="text-text-muted">—</span> : <Usdc value={ticket.refundedAmount} />}
            </Field>
            <Field label="手續費">
              <Usdc value={ticket.feeAmount} />
            </Field>
            <Field label="上鏈狀態">
              <StatusBadge tone={onChain.tone} title={onChain.hint}>
                {onChain.label}
              </StatusBadge>
            </Field>
            <Field label="上鏈交易">
              <TxHashLink hash={ticket.onChainTxHash} explorer={explorer} />
            </Field>
            <Field label="建立時間">{formatDateTime(dateFromIso(ticket.createdAt)) ?? '—'}</Field>
            <Field label="到期時間">{formatDateTime(dateFromUnixSeconds(ticket.expiresAt)) ?? '—'}</Field>
            <Field label="結算期限">{formatDateTime(dateFromUnixSeconds(ticket.settleDeadline)) ?? '—'}</Field>
            <Field label="結算時間">{formatDateTime(dateFromUnixSeconds(ticket.settledAt)) ?? '—'}</Field>
            <Field label="憑證 ID">
              <span className="inline-flex items-center gap-1">
                <span className="address truncate" title={ticket.macaroonId}>
                  {ticket.macaroonId.slice(0, 8)}…
                </span>
                <CopyButton value={ticket.macaroonId} label="複製憑證 ID" />
              </span>
            </Field>
          </dl>
          {ticket.conflict && (
            <p className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
              鏈上結算金額與 Gateway 接受的用量不同：供應商對同一張憑證簽了兩個金額。兩份簽名可作為罰沒證據（D14）。
            </p>
          )}
          {ticket.lastRejectReason && (
            <p className="text-xs text-amber-800">最近一次上鏈被拒絕：{ticket.lastRejectReason}</p>
          )}
          {ticket.legacy && <p className="text-xs text-text-muted">此憑證屬於舊部署，v3 不再處理。</p>}
        </div>
      </details>
    </li>
  )
}

export default function CredentialList({
  role,
  query,
  page,
  onPageChange,
  filter,
  onFilterChange,
  nowSec,
  params,
  explorer,
  idleMessage,
  waiting,
}: {
  role: CredentialRole
  query: GatewayQuery<TicketList>
  page: number
  onPageChange: (page: number) => void
  filter?: string
  onFilterChange?: (value: string) => void
  nowSec: number
  params: TimeWindowParams
  explorer: string | null
  /** 沒有查詢條件（例如未連接錢包）時顯示的說明 */
  idleMessage: string
  waiting: boolean
}) {
  const view = query.view
  const list = view.state === 'ready' ? view.data : null

  return (
    <section className="card overflow-hidden" aria-labelledby={`credentials-${role}`}>
      <div className="card-header flex-wrap">
        <div>
          <h2 id={`credentials-${role}`} className="card-title">
            {role === 'user' ? '支付憑證' : '收到的憑證'}
          </h2>
          <p className="mt-0.5 text-xs text-text-muted">
            {role === 'user' ? '每張憑證是對一個供應商的付款授權，有金額上限與期限。' : '使用者付給你的憑證；結算後每小時逐筆上鏈。'}
          </p>
        </div>
        {onFilterChange && (
          <div className="segmented" role="group" aria-label="依狀態篩選">
            {CREDENTIAL_FILTERS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={filter === option.value}
                onClick={() => onFilterChange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="hidden grid-cols-[7.5rem_minmax(0,1fr)_9rem_8rem_9rem_1rem] gap-x-4 border-b border-line bg-surface-subtle px-5 py-2 md:grid">
        <span className="eyebrow">狀態</span>
        <span className="eyebrow">{role === 'user' ? '供應商' : '付款人'}</span>
        <span className="eyebrow">金額</span>
        <span className="eyebrow">用量</span>
        <span className="eyebrow">時間</span>
        <span />
      </div>

      {(view.state === 'loading' || (view.state === 'idle' && waiting)) && (
        <ul aria-busy="true" className="divide-y divide-line">
          {[0, 1, 2].map((i) => (
            <li key={i} className="flex items-center gap-4 px-5 py-4">
              <span className="skeleton h-5 w-20" />
              <span className="skeleton h-4 flex-1" />
              <span className="skeleton h-4 w-24" />
            </li>
          ))}
        </ul>
      )}

      {view.state === 'idle' && !waiting && <EmptyState icon={<TicketIcon size={18} />} title={idleMessage} />}

      {view.state === 'error' && (
        <div className="px-5 py-6">
          <QueryFootnote view={view} retry={query.retry} />
        </div>
      )}

      {list && list.data.length === 0 && (
        <EmptyState icon={<TicketIcon size={18} />} title={filter ? '沒有符合條件的憑證' : '還沒有任何憑證'}>
          {role === 'user'
            ? '入金後，AI 代理或應用程式向供應商取得憑證時，就會出現在這裡。'
            : '使用者向你簽發憑證後，就會出現在這裡。'}
        </EmptyState>
      )}

      {list && list.data.length > 0 && (
        <ul className="divide-y divide-line">
          {list.data.map((ticket) => (
            <CredentialRow key={ticket.macaroonId} ticket={ticket} role={role} nowSec={nowSec} params={params} explorer={explorer} />
          ))}
        </ul>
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
