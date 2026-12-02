'use client'
import { t } from '@/libs/i18n'

/**
 * 確認對話框（破壞性操作，例如撤銷授權）。
 * 開啟時焦點先放在「取消」（不是危險的那顆）；Tab 只在對話框內循環；Esc 或點遮罩等於取消；關閉後焦點回到原本的元素。
 * 確認進行中（busy）不能關閉，避免以為取消了其實已送出。
 */
import { useEffect, useRef, type ReactNode } from 'react'
import { useFocusTrap } from '@/libs/hooks/useFocusTrap'

export default function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  children: ReactNode
  confirmLabel: string
  busy?: boolean
  /** 確認失敗時的說明（對話框保持開啟，讓使用者可以重試或取消） */
  error?: string | null
  onConfirm: () => void
  onCancel: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel
  const busyRef = useRef(Boolean(busy))
  busyRef.current = Boolean(busy)
  useFocusTrap(panel, open)

  useEffect(() => {
    if (!open) return
    returnFocus.current = document.activeElement as HTMLElement | null
    cancelButton.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      returnFocus.current?.focus?.()
    }
  }, [open])

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="alertdialog" aria-modal="true" aria-label={title}>
      <div className="animate-overlay absolute inset-0 bg-scrim/20" onClick={() => !busy && onCancel()} aria-hidden />
      <div ref={panel} tabIndex={-1} className="relative w-full max-w-md space-y-4 rounded-[20px] bg-surface p-5 shadow-pop outline-none">
        <h2 className="text-lg font-bold text-ink">{title}</h2>
        <div className="space-y-2 text-sm text-text-secondary">{children}</div>
        {error && (
          <p role="alert" className="rounded-[12px] bg-red-50 px-3 py-2 text-sm text-red-800">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancelButton} type="button" className="btn-secondary" onClick={onCancel} disabled={busy}>
            {t("取消")}
          </button>
          <button type="button" className="btn-primary" onClick={onConfirm} disabled={busy} aria-busy={busy ? 'true' : undefined}>
            {busy ? t("處理中…") : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
