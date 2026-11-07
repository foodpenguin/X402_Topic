'use client'

/**
 * 淺色／深色切換（FE-UX-05）：沙色圓形按鈕，顯示「按下去會換成的模式」的圖示。
 * 沒有選過時跟隨系統，系統改變時跟著變；按過之後記住選擇（libs/theme.ts）。
 */
import { useEffect, useState } from 'react'
import { Moon, Sun } from 'lucide-react'
import { t } from '@/libs/i18n'
import { applyTheme, readStoredTheme, systemTheme, type Theme } from '@/libs/theme'

export default function ThemeToggle() {
  // 伺服器輸出時不知道主題；掛載前先畫成淺色的圖示，掛載後改成實際值
  const [theme, setTheme] = useState<Theme>('light')

  useEffect(() => {
    setTheme(readStoredTheme() ?? systemTheme())
    let media: MediaQueryList | null = null
    try {
      media = window.matchMedia('(prefers-color-scheme: dark)')
    } catch {
      return
    }
    const onChange = () => {
      if (readStoredTheme() === null) setTheme(media?.matches ? 'dark' : 'light')
    }
    media.addEventListener('change', onChange)
    return () => media?.removeEventListener('change', onChange)
  }, [])

  const next: Theme = theme === 'dark' ? 'light' : 'dark'
  const label = next === 'dark' ? t('切換為深色模式') : t('切換為淺色模式')

  return (
    <button
      type="button"
      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface-muted text-ink transition-colors hover:bg-line"
      onClick={() => {
        applyTheme(next)
        setTheme(next)
      }}
      aria-label={label}
      title={label}
    >
      {next === 'dark' ? <Moon size={16} aria-hidden /> : <Sun size={16} aria-hidden />}
    </button>
  )
}
