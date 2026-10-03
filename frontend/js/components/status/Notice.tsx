import type { ReactNode } from 'react'

type Tone = 'info' | 'warning' | 'error'

const toneClass: Record<Tone, string> = {
  info: 'border-gray-200 bg-white/70 text-text-secondary',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-red-200 bg-red-50 text-red-800',
}

/** 串接所需的最小狀態提示：一個帶邊框的文字區塊，不引入新的設計元件。 */
export default function Notice({
  tone,
  title,
  children,
  action,
}: {
  tone: Tone
  title?: string
  children?: ReactNode
  action?: ReactNode
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`rounded-xl border px-4 py-3 text-sm flex flex-wrap items-start justify-between gap-3 ${toneClass[tone]}`}
    >
      <div className="min-w-0 space-y-1">
        {title && <p className="font-medium">{title}</p>}
        {children}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

export function TextButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="underline underline-offset-2 font-medium disabled:opacity-50 disabled:no-underline"
    >
      {children}
    </button>
  )
}
