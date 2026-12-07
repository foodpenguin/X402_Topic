'use client'
import { t, getLang } from '@/libs/i18n'

/**
 * 文件站內搜尋：文件目錄上方的「搜尋文件」按鈕，⌘K／Ctrl+K 也能開啟。
 *
 * 索引：第一次開啟時，把每一頁文件以目前的語言畫成靜態 HTML（react-dom/server），取出頁名、說明與每個段落
 * （DocSection 的 id、標題與內文）。內容只有一份（各頁的 t()），中英文都能全文搜尋，不必另外維護索引。
 * 流程圖的圖內文字不進索引（只留圖說）。索引依語言快取在記憶體；頁面與 react-dom/server 只在第一次開啟時才載入。
 *
 * 操作：上下鍵選擇、Enter 前往、Esc 或點遮罩關閉；開啟時 Tab 只在對話框內循環（useFocusTrap）。
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { FileText, Hash, Search, X } from 'lucide-react'
import { searchDocs, type DocEntry, type DocResult } from '@/libs/docs-search'
import { useFocusTrap } from '@/libs/hooks/useFocusTrap'

type PageModule = { default: ComponentType }

/**
 * 建立索引時為 true：各頁是在另一棵 React 樹裡畫成靜態 HTML，不在 Next 的路由裡，
 * 頁面裡的搜尋按鈕（用到 useRouter）此時不畫。
 */
export const DocsIndexingContext = createContext(false)

/** 與文件目錄（DocsLayout 的 NAV）同一個順序 */
const PAGES: { href: string; load: () => Promise<PageModule> }[] = [
  { href: '/docs', load: () => import('@/index_html/docs/page') },
  { href: '/docs/overview', load: () => import('@/index_html/docs/overview/page') },
  { href: '/docs/guide', load: () => import('@/index_html/docs/guide/page') },
  { href: '/docs/provider', load: () => import('@/index_html/docs/provider/page') },
  { href: '/docs/about', load: () => import('@/index_html/docs/about/page') },
  { href: '/docs/risks', load: () => import('@/index_html/docs/risks/page') },
  { href: '/docs/privacy', load: () => import('@/index_html/docs/privacy/page') },
]

const cache = new Map<string, Promise<DocEntry[]>>()

function clean(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** 從一頁畫出來的 HTML 取出頁首與各段落 */
function entriesOf(html: string, href: string, order: number): DocEntry[] {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const article = doc.querySelector('article')
  if (!article) return []
  const title = clean(article.querySelector('header h1')?.textContent)
  const description = clean(article.querySelector('header h1 ~ p')?.textContent)
  // 流程圖：圖內的字（節點、箭頭說明、無障礙標題）不進索引，否則摘要會變成一串黏在一起的圖文字；
  // figure 只留圖說（figcaption）
  article.querySelectorAll('svg, script, style').forEach((el) => el.remove())
  article.querySelectorAll('figure > :not(figcaption)').forEach((el) => el.remove())
  const entries: DocEntry[] = [{ href, page: title, section: null, text: description, order: order * 1000 }]
  article.querySelectorAll('section[id]').forEach((section, i) => {
    const heading = section.querySelector('h2')
    const sectionTitle = clean(heading?.textContent)
    heading?.remove()
    // 表格的儲存格、段落與清單項目之間補空白，摘要才不會把相鄰的字黏在一起
    section.querySelectorAll('td, th, li, p, dt, dd, h3, h4, pre, code').forEach((el) => el.append(' '))
    entries.push({ href: `${href}#${section.id}`, page: title, section: sectionTitle, text: clean(section.textContent), order: order * 1000 + i + 1 })
  })
  return entries
}

async function buildIndex(): Promise<DocEntry[]> {
  const [{ renderToStaticMarkup }, ...modules] = await Promise.all([import('react-dom/server'), ...PAGES.map((p) => p.load())])
  const all: DocEntry[] = []
  modules.forEach((mod, i) => {
    try {
      all.push(...entriesOf(renderToStaticMarkup(createElement(DocsIndexingContext.Provider, { value: true }, createElement(mod.default))), PAGES[i].href, i))
    } catch (error) {
      // 某一頁畫不出來時略過那一頁，其他頁照常可搜尋
      console.warn('[docs-search] skip', PAGES[i].href, error)
    }
  })
  return all
}

function useDocsIndex(enabled: boolean) {
  const [state, setState] = useState<{ lang: string; entries: DocEntry[] | null; error: boolean }>({ lang: '', entries: null, error: false })
  useEffect(() => {
    if (!enabled) return
    const lang = getLang()
    if (state.lang === lang && state.entries) return
    let cancelled = false
    let promise = cache.get(lang)
    if (!promise) {
      promise = buildIndex()
      cache.set(lang, promise)
      promise.catch(() => cache.delete(lang))
    }
    promise.then(
      (entries) => !cancelled && setState({ lang, entries, error: false }),
      () => !cancelled && setState({ lang, entries: null, error: true })
    )
    return () => {
      cancelled = true
    }
  }, [enabled, state.lang, state.entries])
  return state
}

function ResultRow({ result, active, onPick, id }: { result: DocResult; active: boolean; onPick: () => void; id: string }) {
  const { entry, snippet } = result
  return (
    <li id={id} role="option" aria-selected={active}>
      <button
        type="button"
        tabIndex={-1}
        onClick={onPick}
        className={`flex w-full items-start gap-3 rounded-[12px] px-3 py-2.5 text-left transition-colors ${active ? 'bg-surface-muted' : 'hover:bg-surface-subtle'}`}
      >
        <span className="mt-0.5 shrink-0 text-text-muted">{entry.section ? <Hash size={15} aria-hidden /> : <FileText size={15} aria-hidden />}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-ink">{entry.section ?? entry.page}</span>
          <span className="block truncate text-xs text-text-muted">{entry.page}</span>
          {snippet && (
            <span className="mt-1 line-clamp-2 block text-xs text-text-secondary">
              {snippet.before}
              <mark className="rounded-[3px] bg-marigold/50 px-0.5 text-ink">{snippet.match}</mark>
              {snippet.after}
            </span>
          )}
        </span>
      </button>
    </li>
  )
}

/** 建立索引時（另一棵 React 樹、不在路由裡）不畫；判斷放在這裡，不依賴呼叫端 */
export default function DocsSearch() {
  const indexing = useContext(DocsIndexingContext)
  return indexing ? null : <DocsSearchDialog />
}

function DocsSearchDialog() {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const index = useDocsIndex(open)
  const results = useMemo(() => (index.entries ? searchDocs(index.entries, query) : []), [index.entries, query])
  useFocusTrap(panel, open)

  const show = useCallback(() => {
    opener.current = document.activeElement as HTMLElement | null
    setOpen(true)
  }, [])
  const close = useCallback(() => {
    setOpen(false)
    opener.current?.focus?.()
  }, [])

  // ⌘K／Ctrl+K 開啟（在文件區任何地方）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        show()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [show])

  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])
  useEffect(() => setActive(0), [query])

  const pick = (result: DocResult | undefined) => {
    if (!result) return
    setOpen(false)
    setQuery('')
    router.push(result.entry.href)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((i) => Math.max(i - 1, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      pick(results[active])
    }
  }

  // 選取的結果捲到看得見的位置
  useEffect(() => {
    document.getElementById(`docs-search-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

  return (
    <>
      <button
        type="button"
        onClick={show}
        className="flex w-full items-center gap-2 rounded-[10px] bg-surface-muted px-3 py-2 text-sm text-text-muted transition-colors hover:text-ink"
        aria-haspopup="dialog"
      >
        <Search size={15} aria-hidden />
        <span className="flex-1 text-left">{t("搜尋文件")}</span>
        <kbd className="hidden rounded-[5px] bg-surface px-1.5 py-0.5 font-mono text-[11px] text-text-muted lg:inline">{isMac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>

      {/* 掛在 body 下：文件目錄是 sticky，會形成自己的堆疊層，對話框放在裡面會被頂部列蓋住 */}
      {open && createPortal(
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={t("搜尋文件")}>
          <div className="animate-overlay absolute inset-0 bg-scrim/30" onClick={close} aria-hidden />
          <div
            ref={panel}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            className="absolute inset-x-3 top-[10vh] mx-auto flex max-h-[75vh] max-w-xl flex-col overflow-hidden rounded-[18px] bg-surface shadow-pop outline-none"
          >
            <div className="flex items-center gap-2 border-b-2 border-dashed border-line px-4 py-3">
              <Search size={17} className="shrink-0 text-text-muted" aria-hidden />
              <input
                ref={input}
                type="text"
                enterKeyHint="search"
                autoComplete="off"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("輸入關鍵字，例如 Exit、爭議、簽名")}
                className="min-w-0 flex-1 border-0 bg-transparent p-0 text-base text-ink placeholder:text-text-muted focus:outline-none focus:ring-0"
                role="combobox"
                aria-expanded={results.length > 0}
                aria-controls="docs-search-results"
                aria-activedescendant={results.length > 0 ? `docs-search-${active}` : undefined}
                aria-label={t("搜尋文件")}
              />
              <button type="button" onClick={close} className="rounded-lg p-1 text-text-muted hover:bg-surface-muted hover:text-ink" aria-label={t("關閉搜尋")}>
                <X size={17} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {index.error && <p className="px-3 py-6 text-center text-sm text-text-muted">{t("無法建立搜尋索引，請重新整理頁面再試。")}</p>}
              {!index.error && !index.entries && <p className="px-3 py-6 text-center text-sm text-text-muted">{t("正在建立索引…")}</p>}
              {index.entries && query.trim() === '' && <p className="px-3 py-6 text-center text-sm text-text-muted">{t("搜尋所有文件的標題與內文。")}</p>}
              {index.entries && query.trim() !== '' && results.length === 0 && (
                <div className="px-3 py-6 text-center text-sm text-text-muted">
                  <p>{t("找不到「{0}」。", query.trim())}</p>
                  <p className="mt-1">{t("試試其他關鍵字，或從使用者教學開始看。")}</p>
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      setQuery('')
                      router.push('/docs/guide')
                    }}
                    className="mt-3 rounded-[10px] bg-surface-muted px-3 py-1.5 text-sm font-semibold text-ink hover:bg-surface-subtle"
                  >
                    {t("前往使用者教學")}
                  </button>
                </div>
              )}
              {results.length > 0 && (
                <ul id="docs-search-results" role="listbox" aria-label={t("搜尋結果")} className="space-y-0.5">
                  {results.map((result, i) => (
                    <ResultRow key={result.entry.href} id={`docs-search-${i}`} result={result} active={i === active} onPick={() => pick(result)} />
                  ))}
                </ul>
              )}
            </div>
            <p className="hidden border-t-2 border-dashed border-line px-4 py-2 text-[11px] text-text-muted sm:block">{t("↑↓ 選擇 · Enter 前往 · Esc 關閉")}</p>
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
