'use client'

/**
 * 介面語言（libs/i18n.ts）：記住使用者的選擇（localStorage）、同步 <html lang> 與分頁標題，
 * 切換時以 LangBoundary 重新掛載介面，讓每個 t() 都取到新語言。
 *
 * 第一次繪製一律用繁體中文（與伺服器輸出一致，避免 hydration 不符），掛載後才讀取記住的語言；
 * 記住英文時，頁面在換好語言前保持隱藏（LANG_BOOT_SCRIPT）。
 */
import { createContext, Fragment, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { LANGS, readStoredLang, revealPage, setCurrentLang, storeLang, type Lang } from '@/libs/i18n'
import { site } from '@/lang/zh-TW'

type LocaleState = { lang: Lang; setLang: (lang: Lang) => void }

const LocaleContext = createContext<LocaleState>({ lang: 'zh-TW', setLang: () => undefined })

export function useLocale(): LocaleState {
  return useContext(LocaleContext)
}

export default function LocaleProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>('zh-TW')
  // 在子元件繪製之前設定，讓這一輪的 t() 都用目前語言
  setCurrentLang(lang)

  useEffect(() => {
    const stored = readStoredLang()
    if (stored && stored !== 'zh-TW') setLangState(stored)
  }, [])

  useEffect(() => {
    if (lang === (readStoredLang() ?? 'zh-TW')) revealPage()
  }, [lang])

  useEffect(() => {
    document.documentElement.lang = LANGS.find((item) => item.code === lang)?.htmlLang ?? 'zh-Hant'
    // Next.js 換頁時會把 <title> 設回 metadata 的中文標題，所以持續改回目前語言。
    // 頁面可在 <html data-page-title> 指定自己的標題（文件區用），沒有時用站名。
    const applyTitle = () => {
      const wanted = document.documentElement.dataset.pageTitle || site.title
      if (document.title !== wanted) document.title = wanted
    }
    applyTitle()
    const observer = new MutationObserver(applyTitle)
    observer.observe(document.head, { subtree: true, childList: true, characterData: true })
    return () => observer.disconnect()
  }, [lang])

  const setLang = useCallback((next: Lang) => {
    storeLang(next)
    setLangState(next)
  }, [])

  return <LocaleContext.Provider value={{ lang, setLang }}>{children}</LocaleContext.Provider>
}

/** 換語言時重新掛載底下的介面（表單輸入、開著的抽屜會重設；查詢快取與錢包連線保留） */
export function LangBoundary({ children }: { children: ReactNode }) {
  const { lang } = useLocale()
  return <Fragment key={lang}>{children}</Fragment>
}
