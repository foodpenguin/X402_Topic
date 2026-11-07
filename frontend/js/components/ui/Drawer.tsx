'use client'
import { getLang, t } from '@/libs/i18n'

/**
 * 右側明細抽屜（版面圖鑑 P02 的「點一列從右側抽屜看明細」）。
 * Esc 或點遮罩關閉；開啟時焦點移到抽屜、Tab 只在抽屜內循環，關閉後回到原本的元素；桌面寬 420px，手機全寬。
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useFocusTrap } from '@/libs/hooks/useFocusTrap'

export default function Drawer({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  code,
}: {
  open: boolean
  title: string
  /** 標題列左側的英文像素標籤（例如 CREDENTIAL） */
  code?: string
  subtitle?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  const panel = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  // 父元件每秒重繪（倒數計時）時 onClose 會是新的函式；以 ref 保存，避免焦點被反覆搶走
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useFocusTrap(panel, open)

  useEffect(() => {
    if (!open) return
    returnFocus.current = document.activeElement as HTMLElement | null
    panel.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      returnFocus.current?.focus?.()
    }
  }, [open])

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <div className="animate-overlay absolute inset-0 bg-ink/20" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        tabIndex={-1}
        className="animate-drawer absolute inset-y-0 right-0 flex w-full flex-col overflow-hidden bg-surface shadow-pop outline-none sm:w-[440px] sm:rounded-l-[20px]"
      >
        <div className="flex items-start justify-between gap-3 bg-ink-soft px-5 py-3.5 text-surface-subtle">
          <div className="min-w-0">
            <h2 className="truncate text-base font-bold">
              {/* 英文介面的標題本身就是英文，不再重複像素代碼 */}
              {code && getLang() !== 'en' && <span className="mr-2 font-pixel text-xs font-normal text-marigold">{code}</span>}
              {title}
            </h2>
            {subtitle && <div className="mt-0.5 text-xs text-on-dark">{subtitle}</div>}
          </div>
          <button
            type="button"
            className="-mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-surface-subtle transition-colors hover:bg-surface-subtle/10"
            onClick={onClose}
            aria-label={t("關閉明細")}
          >
            <X size={18} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-5">{children}</div>
        {footer && <div className="border-t-2 border-dashed border-line px-5 py-3">{footer}</div>}
      </div>
    </div>
  )
}
