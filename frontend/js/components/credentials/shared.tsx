'use client'

/** 憑證畫面共用的小元件與文字（表格、明細抽屜、總覽都會用到）。 */
import type { ReactNode } from 'react'
import type { Ticket } from '@/libs/api/types'
import { relativeTime, usagePercent } from '@/libs/credentials'
import { dateFromIso, dateFromUnixSeconds, formatDateTime } from '@/libs/format'

export type CredentialRole = 'user' | 'provider'

export const CREDENTIAL_FILTERS = [
  { value: '', label: '全部' },
  { value: 'LOCKED', label: '圈存中' },
  { value: 'SETTLED', label: '已結算' },
  { value: 'EXPIRED', label: '已釋放' },
] as const

export function when(sec: number | null, nowSec: number): string {
  if (sec === null) return '—'
  return relativeTime(sec, nowSec) ?? formatDateTime(dateFromUnixSeconds(sec)) ?? '—'
}

/** 列表上的時間欄：依狀態顯示最相關的時間點。 */
export function credentialTimeLabel(ticket: Ticket, nowSec: number): { text: string; sortKey: number } {
  if (ticket.status === 'LOCKED' && ticket.expiresAt !== null) {
    return {
      text: ticket.expiresAt > nowSec ? `${when(ticket.expiresAt, nowSec)}到期` : `已到期 · ${when(ticket.expiresAt, nowSec)}`,
      sortKey: ticket.expiresAt,
    }
  }
  if (ticket.status === 'EXPIRED' && ticket.settleDeadline !== null) {
    return { text: `釋放於 ${when(ticket.settleDeadline, nowSec)}`, sortKey: ticket.settleDeadline }
  }
  if (ticket.settledAt !== null) return { text: `結算於 ${when(ticket.settledAt, nowSec)}`, sortKey: ticket.settledAt }
  const created = dateFromIso(ticket.createdAt)
  return { text: formatDateTime(created) ?? '—', sortKey: created ? Math.floor(created.getTime() / 1000) : 0 }
}

export function UsageBar({ ticket }: { ticket: Ticket }) {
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

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label">{label}</dt>
      <dd className="mt-0.5 text-sm text-ink">{children}</dd>
    </div>
  )
}

export const PHASE_TEXT: Record<string, string> = {
  active: '使用中：到期前可向供應商呼叫服務',
  'report-grace': '回報寬限：供應商仍可向 Gateway 回報用量',
  settling: '結算期：只能上鏈結算，不能再回報',
  closed: '已過結算期限：不能再結算，未結算的圈存已釋放',
}
