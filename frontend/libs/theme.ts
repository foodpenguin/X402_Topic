/**
 * 淺色／深色模式（FE-UX-05；色票見 docs/STYLE_DESIGN.md §5）。
 *
 * - 沒有選過時跟隨系統（prefers-color-scheme），系統切換時跟著變；按過切換鈕後記住選擇。
 * - 選擇記在 localStorage（只是個人偏好，讀寫失敗時退回跟隨系統）。
 * - 色彩只在 css/globals.css 以 CSS 變數定義：<html data-theme="dark"> 或系統為深色且沒有 data-theme="light" 時套用深色。
 */
export type Theme = 'light' | 'dark'

const STORAGE_KEY = 'settle402:theme'

/**
 * 放在 <head> 的同步腳本：在第一次繪製前套用記住的選擇，避免深色使用者先看到一閃的淺色頁面。
 * 沒有選過時不設定屬性，由 CSS 的 prefers-color-scheme 決定。
 */
export const THEME_BOOT_SCRIPT = `try{var t=localStorage.getItem('${STORAGE_KEY}');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}`

export function readStoredTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    return value === 'dark' || value === 'light' ? value : null
  } catch {
    return null
  }
}

export function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
  try {
    window.localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // 無法記住時只在這次瀏覽有效
  }
}
