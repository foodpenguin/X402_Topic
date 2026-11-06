/**
 * 介面語言（繁體中文／English；STYLE_DESIGN §10）。
 *
 * - 程式裡的文字一律寫中文，以 t('中文', ...參數) 包住；英文版在 lang/en.ts（以中文原文為鍵）。
 *   查不到翻譯時顯示中文原文。參數以 {0}、{1}… 代入。
 * - 目前語言是模組層級的狀態：LocaleProvider 在每次繪製前設定，切換語言時整個介面重新掛載，
 *   所以元件與 libs 裡的 t() 都會取到新語言。
 * - 寫在模組最上層的常數（例如 lang/*.ts 的文案物件）用 lazy() 包住，讀取時才依目前語言產生。
 * - 句子裡有變數時整句交給 t()，用 {0} 標位置，不要把一句拆成好幾段：英文語序和中文不同。
 *   句子裡夾著連結或粗體等元件時用 tn()；同一句中文在不同位置需要不同英文時用 tc()。
 * - 金額、地址、區塊號、合約函式與錯誤名稱不翻譯。
 */
import { createElement, Fragment, type ReactNode } from 'react'
import { EN } from '@/lang/en'

export type Lang = 'zh-TW' | 'en'

export const LANGS: { code: Lang; short: string; name: string; htmlLang: string }[] = [
  { code: 'zh-TW', short: '繁中', name: '繁體中文', htmlLang: 'zh-Hant' },
  { code: 'en', short: 'EN', name: 'English', htmlLang: 'en' },
]

const STORAGE_KEY = 'settle402:lang'
const PENDING_ATTR = 'data-lang-pending'

/**
 * 放在 <head> 的同步腳本：伺服器輸出的是繁體中文，記住英文的使用者要等 hydration 後才換語言。
 * 這段期間先隱藏頁面（樣式在 css/globals.css），才不會閃一下中文；腳本載入失敗時 2.5 秒後照常顯示。
 */
export const LANG_BOOT_SCRIPT = `try{if(localStorage.getItem('${STORAGE_KEY}')==='en'){var d=document.documentElement;d.setAttribute('${PENDING_ATTR}','');setTimeout(function(){d.removeAttribute('${PENDING_ATTR}')},2500)}}catch(e){}`

/** 語言已套用，顯示頁面 */
export function revealPage(): void {
  document.documentElement.removeAttribute(PENDING_ATTR)
}

let current: Lang = 'zh-TW'

export function getLang(): Lang {
  return current
}

/** 只由 LocaleProvider 呼叫 */
export function setCurrentLang(lang: Lang): void {
  current = lang
}

export function readStoredLang(): Lang | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    return value === 'en' || value === 'zh-TW' ? value : null
  } catch {
    return null
  }
}

export function storeLang(lang: Lang): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    // 無法儲存只是下次不記得
  }
}

function lookup(zh: string, context?: string): string {
  if (current !== 'en') return zh
  return (context === undefined ? undefined : EN[`${context}|${zh}`]) ?? EN[zh] ?? zh
}

function fill(base: string, args: unknown[]): string {
  if (args.length === 0) return base
  return base.replace(/\{(\d+)\}/g, (match, index: string) => {
    const value = args[Number(index)]
    return value === undefined || value === null ? '' : String(value)
  })
}

/** 依目前語言回傳文字；{0}、{1}… 依序代入參數。 */
export function t(zh: string, ...args: unknown[]): string {
  return fill(lookup(zh), args)
}

/** 同一句中文在不同位置需要不同英文時用（例如導覽的「供應商」是 Providers）：lang/en.ts 以「context|中文」為鍵，查不到再用一般翻譯。 */
export function tc(context: string, zh: string, ...args: unknown[]): string {
  return fill(lookup(zh, context), args)
}

/** 句子裡夾著連結、粗體等元件時用：依目前語言的語序，把 {0}、{1}… 換成對應的節點。 */
export function tn(zh: string, ...nodes: ReactNode[]): ReactNode {
  const parts = lookup(zh).split(/(\{\d+\})/)
  return createElement(
    Fragment,
    null,
    ...parts.map((part) => {
      const match = /^\{(\d+)\}$/.exec(part)
      return match ? nodes[Number(match[1])] : part
    })
  )
}

/**
 * 模組最上層的文案物件或陣列：每次讀取屬性時依目前語言產生（同一語言只產生一次）。
 * 呼叫端照常使用，例如 homeText.hero.title、navLinks.map(...)、Object.entries(footerLinks)。
 */
export function lazy<T extends object>(factory: () => T): T {
  const cache: Partial<Record<Lang, T>> = {}
  const value = (): T => (cache[current] ??= factory())
  const target = value()
  return new Proxy(target, {
    get: (_, key) => {
      const v = value()
      const out = Reflect.get(v, key, v)
      return typeof out === 'function' && Array.isArray(v) ? out.bind(v) : out
    },
    has: (_, key) => Reflect.has(value(), key),
    ownKeys: () => Reflect.ownKeys(value()),
    getOwnPropertyDescriptor: (_, key) => {
      const d = Reflect.getOwnPropertyDescriptor(value(), key)
      return d ? { ...d, configurable: true } : d
    },
  })
}
