'use client'

/**
 * 語言切換（STYLE_DESIGN §9）：沙色膠囊按鈕「文A＋目前語言＋▾」，選單是深色標題列的浮層，
 * 選項顯示語言代碼、該語言自己的名稱與打勾；點外面、按 Esc 或選完即關閉。
 */
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Globe } from 'lucide-react'
import { useLocale } from '@/js/components/LocaleProvider'
import { LANGS } from '@/libs/i18n'

export default function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { lang, setLang } = useLocale()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const current = LANGS.find((item) => item.code === lang) ?? LANGS[0]

  useEffect(() => {
    if (!open) return
    const onPointer = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        className={`inline-flex h-9 items-center rounded-full bg-surface-muted px-3 text-sm font-semibold text-ink transition-colors hover:bg-line ${compact ? 'gap-1.5 !px-2.5' : 'gap-2'}`}
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="切換語言 Language"
      >
        {/* 地球圖示：與常見網站（例如 Microsoft）的語言切換一致，不必看懂文字也認得出來 */}
        <Globe size={16} className="shrink-0 text-text-secondary" aria-hidden />
        {compact ? current.code === 'en' ? 'EN' : '中' : current.short}
        {!compact && <ChevronDown size={13} className="text-text-muted" aria-hidden />}
      </button>
      {open && (
        <div className="lang-menu absolute right-0 top-[calc(100%+8px)] z-50 min-w-[11.5rem] overflow-hidden rounded-[14px] bg-surface shadow-pop" role="listbox" aria-label="Language">
          <div className="bg-ink-soft px-3.5 py-2 font-pixel text-[10px] text-cream">LANGUAGE · 語言</div>
          {LANGS.map((item) => {
            const active = item.code === lang
            return (
              <button
                key={item.code}
                type="button"
                role="option"
                aria-selected={active}
                lang={item.htmlLang}
                className={`flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm font-semibold text-ink transition-[padding,background-color] duration-200 hover:pl-5 ${active ? 'bg-surface-subtle' : 'hover:bg-surface-subtle'}`}
                onClick={() => {
                  setOpen(false)
                  if (!active) setLang(item.code)
                }}
              >
                <span className="w-6 font-pixel text-[11px] font-normal text-text-muted">{item.code === 'en' ? 'EN' : 'ZH'}</span>
                <span className="flex-1">{item.name}</span>
                {active && <Check size={15} className="text-emerald-700" aria-hidden />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
