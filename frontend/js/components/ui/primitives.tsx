'use client'
import { getLang, t } from '@/libs/i18n'

/** 共用的小元件：狀態標籤、指標、空狀態、分頁、地址、金額。樣式類別定義在 css/globals.css。 */
import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink } from 'lucide-react'
import type { Tone } from '@/libs/credentials'
import { formatUsdc, shortAddress } from '@/libs/format'
import { dataText } from '@/lang/app'

const toneClass: Record<Tone, string> = {
  neutral: 'badge-neutral',
  success: 'badge-success',
  warning: 'badge-warning',
  danger: 'badge-danger',
  info: 'badge-info',
  brand: 'badge-brand',
}

export function StatusBadge({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={toneClass[tone]} title={title}>
      <span className="dot" aria-hidden />
      {children}
    </span>
  )
}

const STAT_TONE = {
  plain: { box: '', label: 'label', value: '', muted: 'text-text-muted' },
  // 深色計分板（每頁最多一個加角框，見 STYLE_DESIGN §7.1）
  dark: { box: 'rounded-[14px] bg-ink-soft p-5', label: 'font-pixel text-[11px] uppercase text-marigold', value: '!text-surface-subtle', muted: 'text-on-dark' },
  panel: { box: 'rounded-[14px] bg-surface-subtle p-5', label: 'font-pixel text-[11px] uppercase text-text-muted', value: '', muted: 'text-text-muted' },
  brand: { box: 'rounded-[14px] bg-brand p-5', label: 'font-pixel text-[11px] uppercase text-ink', value: '', muted: 'text-ink/75' },
} as const

/** 指標卡片的內容：標籤、主數字、補充說明。value 為 null 表示資料未知或尚未取得。tone 不是 plain 時畫成計分板色塊。 */
export function Stat({
  label,
  value,
  unit,
  hint,
  loading,
  emphasis,
  tone = 'plain',
  code,
  brackets,
}: {
  label: string
  value: string | null
  unit?: string
  hint?: ReactNode
  loading?: boolean
  emphasis?: boolean
  tone?: keyof typeof STAT_TONE
  /** 計分板左上的英文像素標籤（例如 AVAILABLE）；英文介面只顯示 label */
  code?: string
  brackets?: boolean
}) {
  const look = STAT_TONE[tone]
  return (
    <div className={`min-w-0 space-y-1.5 ${look.box} ${brackets ? 'brackets' : ''}`}>
      <p className={look.label}>
        {/* 英文介面的標籤本身就是英文，不再重複像素代碼 */}
        {code && getLang() !== 'en' ? `${code} · ${label}` : label}
      </p>
      {loading ? (
        <div className="skeleton h-8 w-32" aria-busy="true">
          <span className="sr-only">{t("載入中")}</span>
        </div>
      ) : (
        <p className={`stat-value truncate ${emphasis ? 'md:text-[1.75rem]' : ''} ${look.value}`}>
          {value ?? <span className={look.muted}>{dataText.placeholder}</span>}
          {value !== null && unit && <span className={`ml-1.5 text-sm font-medium ${look.muted}`}>{unit}</span>}
        </p>
      )}
      {hint && <div className={`text-xs ${look.muted}`}>{hint}</div>}
    </div>
  )
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      {icon && <div className="halftone mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-surface-muted text-text-secondary">{icon}</div>}
      <p className="text-sm font-medium text-ink">{title}</p>
      {children && <div className="mt-1 max-w-sm text-sm text-text-muted">{children}</div>}
    </div>
  )
}

export function Pagination({
  page,
  totalPages,
  totalItems,
  onChange,
  disabled,
}: {
  page: number
  totalPages: number
  totalItems: number
  onChange: (page: number) => void
  disabled?: boolean
}) {
  if (totalPages <= 1) return null
  return (
    <div className="flex items-center justify-between gap-3 border-t-2 border-dashed border-line px-5 py-3 text-xs text-text-muted">
      <span>
        {t("第 {0} / {1} 頁 · 共 {2} 筆", page, totalPages, totalItems.toLocaleString(getLang()))}</span>
      <div className="flex gap-1">
        <button
          type="button"
          className="btn-secondary btn-sm !px-2"
          onClick={() => onChange(page - 1)}
          disabled={disabled || page <= 1}
          aria-label={t("上一頁")}
        >
          <ChevronLeft size={15} />
        </button>
        <button
          type="button"
          className="btn-secondary btn-sm !px-2"
          onClick={() => onChange(page + 1)}
          disabled={disabled || page >= totalPages}
          aria-label={t("下一頁")}
        >
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  )
}

export function CopyButton({ value, label = t("複製") }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <button
      type="button"
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-muted hover:text-ink"
      onClick={(event) => {
        event.stopPropagation()
        event.preventDefault()
        navigator.clipboard.writeText(value).then(
          () => setCopied(true),
          () => undefined
        )
      }}
      aria-label={copied ? t("已複製") : label}
      title={copied ? t("已複製") : label}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  )
}

/** 縮寫地址＋複製按鈕；full=true 顯示完整地址。 */
export function AddressText({ address, full = false }: { address: string | null | undefined; full?: boolean }) {
  if (!address) return <span className="text-text-muted">{dataText.placeholder}</span>
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className={`address ${full ? 'break-all' : ''}`} title={address}>
        {full ? address : shortAddress(address) ?? address}
      </span>
      <CopyButton value={address} label={t("複製地址")} />
    </span>
  )
}

/** 交易雜湊：有區塊瀏覽器時連結過去。 */
export function TxHashLink({ hash, explorer }: { hash: string | null; explorer?: string | null }) {
  if (!hash) return <span className="text-text-muted">{dataText.placeholder}</span>
  const label = `${hash.slice(0, 10)}…${hash.slice(-6)}`
  if (!explorer) return <span className="address">{label}</span>
  return (
    <a
      href={`${explorer.replace(/\/+$/, '')}/tx/${hash}`}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 font-mono text-[0.8125rem] text-text-secondary underline decoration-line-strong underline-offset-4 hover:text-ink"
    >
      {label}
      <ExternalLink size={12} aria-hidden />
    </a>
  )
}

/** USDC 金額；未知（null）顯示佔位符號，不顯示 0。 */
export function Usdc({ value, unit = true, className = '' }: { value: string | null | undefined; unit?: boolean; className?: string }) {
  const text = formatUsdc(value)
  if (text === null) return <span className={`text-text-muted ${className}`}>{dataText.unknown}</span>
  return (
    <span className={`tabular-nums ${className}`}>
      {text}
      {unit && <span className="ml-1 text-text-muted">USDC</span>}
    </span>
  )
}
