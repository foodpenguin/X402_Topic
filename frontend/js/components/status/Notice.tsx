import type { ReactNode } from 'react'

type Tone = 'info' | 'warning' | 'error'

const toneClass: Record<Tone, string> = {
  info: 'bg-surface-subtle text-text-secondary',
  // 深色模式：警告與錯誤加實色外框（C 混合：實色只給需要注意的地方）
  warning: 'bg-amber-50 text-amber-900 shadow-[inset_0_0_0_1px_rgb(var(--c-amber-700)/var(--selected-ring))]',
  error: 'bg-red-50 text-red-800 shadow-[inset_0_0_0_1px_rgb(var(--c-red-700)/var(--selected-ring))]',
}

/** 串接所需的最小狀態提示：一個純色底的文字區塊，不引入新的設計元件。 */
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
      className={`rounded-[12px] px-4 py-3 text-sm flex flex-wrap items-start justify-between gap-3 ${toneClass[tone]}`}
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
