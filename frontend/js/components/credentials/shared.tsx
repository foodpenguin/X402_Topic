'use client'
import { t, lazy } from '@/libs/i18n'

/** 憑證畫面共用的小元件與文字（表格、明細抽屜、總覽都會用到）。 */
import type { ReactNode } from 'react'
import type { Ticket } from '@/libs/api/types'
import { relativeTime, usagePercent } from '@/libs/credentials'
import { dateFromIso, dateFromUnixSeconds, formatDateTime } from '@/libs/format'

export type CredentialRole = 'user' | 'provider'

export const CREDENTIAL_FILTERS = lazy(() => ([
  { value: '', label: t("全部") },
  { value: 'LOCKED', label: t("圈存中") },
  { value: 'SETTLED', label: t("已結算") },
  { value: 'EXPIRED', label: t("已釋放") },
] as const))

export function when(sec: number | null, nowSec: number): string {
  if (sec === null) return '—'
  return relativeTime(sec, nowSec) ?? formatDateTime(dateFromUnixSeconds(sec)) ?? '—'
}

/** 列表上的時間欄：依狀態顯示最相關的時間點。 */
export function credentialTimeLabel(ticket: Ticket, nowSec: number): { text: string; sortKey: number } {
  if (ticket.status === 'LOCKED' && ticket.expiresAt !== null) {
    return {
      text: ticket.expiresAt > nowSec ? t("{0}到期", when(ticket.expiresAt, nowSec)) : t("已到期 · {0}", when(ticket.expiresAt, nowSec)),
      sortKey: ticket.expiresAt,
    }
  }
  if (ticket.status === 'EXPIRED' && ticket.settleDeadline !== null) {
    return { text: t("釋放於 {0}", when(ticket.settleDeadline, nowSec)), sortKey: ticket.settleDeadline }
  }
  if (ticket.settledAt !== null) return { text: t("結算於 {0}", when(ticket.settledAt, nowSec)), sortKey: ticket.settledAt }
  const created = dateFromIso(ticket.createdAt)
  return { text: formatDateTime(created) ?? '—', sortKey: created ? Math.floor(created.getTime() / 1000) : 0 }
}

export function UsageBar({ ticket }: { ticket: Ticket }) {
  const percent = usagePercent(ticket)
  if (percent === null) {
    const text = ticket.status === 'LOCKED' ? t("用量待回報") : ticket.status === 'EXPIRED' ? t("未使用，已全額釋放") : t("用量未知")
    return <span className="text-xs text-text-muted">{text}</span>
  }
  return (
    <span className="flex items-center gap-2" title={t("實際用量占上限 {0}%", percent)}>
      <span className="grid w-[88px] grid-cols-10 gap-[2px]" aria-hidden>
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i} className={`h-2.5 rounded-[2px] ${i < Math.round(percent / 10) ? 'bg-ink' : 'bg-surface-muted'}`} />
        ))}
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

export const PHASE_TEXT: Record<string, string> = lazy(() => ({
  active: t("使用中"),
  'report-grace': t("回報期限"),
  settling: t("結算期（只能上鏈結算）"),
  closed: t("已過結算期限"),
}))
