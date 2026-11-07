'use client'
import { useEffect, type RefObject } from 'react'

/**
 * 對話框（抽屜、手機選單）的焦點鎖定（FE-FIX-01）。
 *
 * 開啟期間按 Tab／Shift+Tab 只在容器內的可聚焦元素之間循環，不會移到背後的頁面。
 * 只在目前焦點位於容器內（或落在 body）時接手：錢包簽名視窗等另外以 portal 開在頁面最外層的對話框
 * 取得焦點時不干涉，否則會把焦點從簽名視窗搶回來。
 * 開啟時的初始焦點與關閉後的焦點還原由呼叫端處理（Drawer 已有）。
 */
const FOCUSABLE = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'audio[controls]',
  'video[controls]',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    // 隱藏（display:none、收合的 details 內容）與 inert 的元素不能聚焦，略過
    (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
  )
}

export function useFocusTrap(ref: RefObject<HTMLElement>, active: boolean) {
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.defaultPrevented) return
      const root = ref.current
      if (!root) return
      const current = document.activeElement
      const inside = current instanceof Node && root.contains(current)
      if (!inside && current !== document.body && current !== null) return
      const items = focusables(root)
      if (items.length === 0) {
        event.preventDefault()
        root.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey) {
        if (!inside || current === first || current === root) {
          event.preventDefault()
          last.focus()
        }
      } else if (!inside || current === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [active, ref])
}
