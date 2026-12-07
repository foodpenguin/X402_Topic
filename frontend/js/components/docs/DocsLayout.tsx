'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 文件區的版面：左側文件目錄、中間內容、右側本頁目錄。內容是給一般讀者的簡介與教學（認識產品、使用者教學、成為供應商、已知風險與隱私），不放協議規格；各頁文字寫在頁面裡。
 *
 * - 寬度：比一般頁面寬（最寬 100rem）；手機上左側目錄改為可橫向捲動的列，本頁目錄隱藏。
 * - 本頁目錄會標示目前瀏覽到的段落（IntersectionObserver），點選後平滑捲動。
 * - 頂端與底部有上一篇／下一篇（依左側目錄的順序）；捲動一段距離後出現「回到頂端」按鈕。
 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, ArrowUp, Check, Copy } from 'lucide-react'
import { PixelBurst } from '@/js/components/ui/Motion'
import DocsSearch from '@/js/components/docs/DocsSearch'

const NAV = lazy(() => ([
  { href: '/docs', label: t("概覽") },
  { href: '/docs/overview', label: t("認識 Settle402") },
  { href: '/docs/guide', label: t("使用者教學") },
  { href: '/docs/provider', label: t("成為供應商") },
  { href: '/docs/about', label: t("關於本計畫") },
  { href: '/docs/risks', label: t("測試與已知風險") },
  { href: '/docs/privacy', label: t("隱私說明") },
]))

type TocItem = { id: string; label: string }

/** 目前畫面上方附近的段落：取「頂端已進入視窗上方 30% 範圍」的最後一個段落。 */
function useActiveSection(ids: string[]): string | null {
  const [active, setActive] = useState<string | null>(ids[0] ?? null)
  const key = ids.join('|')

  useEffect(() => {
    if (ids.length === 0) return
    const update = () => {
      const offset = window.innerHeight * 0.3
      let current: string | null = ids[0]
      for (const id of ids) {
        const el = document.getElementById(id)
        if (el && el.getBoundingClientRect().top - offset <= 0) current = id
      }
      // 捲到頁尾時，最後一段即使標題沒到上方也算目前段落
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = ids[ids.length - 1]
      setActive(current)
    }
    const observer = new IntersectionObserver(update, { rootMargin: '0px 0px -60% 0px', threshold: [0, 1] })
    ids.forEach((id) => {
      const el = document.getElementById(id)
      if (el) observer.observe(el)
    })
    window.addEventListener('scroll', update, { passive: true })
    update()
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', update)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return active
}

/** 依左側目錄順序的上一篇／下一篇。 */
function usePager(pathname: string) {
  const index = NAV.findIndex((item) => item.href === pathname)
  return {
    prev: index > 0 ? NAV[index - 1] : null,
    next: index >= 0 && index < NAV.length - 1 ? NAV[index + 1] : null,
  }
}

function PagerTop({ pathname }: { pathname: string }) {
  const { prev, next } = usePager(pathname)
  if (!prev && !next) return null
  return (
    <div className="mb-6 flex items-center justify-between gap-3 text-sm">
      {prev ? (
        <Link href={prev.href} className="group inline-flex items-center gap-1.5 text-text-muted transition-colors hover:text-ink">
          <ArrowLeft size={15} className="transition-transform group-hover:-translate-x-0.5" aria-hidden />
          {prev.label}
        </Link>
      ) : (
        <span />
      )}
      {next && (
        <Link href={next.href} className="group inline-flex items-center gap-1.5 text-text-muted transition-colors hover:text-ink">
          {next.label}
          <ArrowRight size={15} className="transition-transform group-hover:translate-x-0.5" aria-hidden />
        </Link>
      )}
    </div>
  )
}

function PagerBottom({ pathname }: { pathname: string }) {
  const { prev, next } = usePager(pathname)
  if (!prev && !next) return null
  return (
    <nav aria-label={t("上一篇與下一篇")} className="mt-10 grid gap-3 border-t-2 border-dashed border-line pt-8 sm:grid-cols-2">
      {prev ? (
        <Link href={prev.href} className="card card-interactive group px-5 py-4">
          <span className="font-pixel text-[11px] text-text-muted">{t("◀ PREV · 上一篇")}</span>
          <span className="mt-1 flex items-center gap-1.5 font-medium text-ink">
            <ArrowLeft size={15} className="transition-transform group-hover:-translate-x-0.5" aria-hidden />
            {prev.label}
          </span>
        </Link>
      ) : (
        <span className="hidden sm:block" />
      )}
      {next && (
        <Link href={next.href} className="card card-interactive group bg-brand px-5 py-4 text-right">
          <span className="font-pixel text-[11px] text-ink">{t("下一篇 · NEXT ▶")}</span>
          <span className="mt-1 flex items-center justify-end gap-1.5 font-medium text-ink">
            {next.label}
            <ArrowRight size={15} className="transition-transform group-hover:translate-x-0.5" aria-hidden />
          </span>
        </Link>
      )}
    </nav>
  )
}

/** 捲動超過一個畫面高度後出現；點擊回到頂端。 */
function BackToTop() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    const onScroll = () => setShow(window.scrollY > window.innerHeight * 0.8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  return (
    <button
      type="button"
      onClick={() => window.scrollTo({ top: 0 })}
      aria-label={t("回到頂端")}
      title={t("回到頂端")}
      className={`fixed bottom-6 right-6 z-30 flex h-11 w-11 items-center justify-center bg-brand text-ink [clip-path:var(--px-corner)] transition-all duration-200 hover:bg-marigold ${
        show ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-2 opacity-0'
      }`}
      tabIndex={show ? 0 : -1}
    >
      <ArrowUp size={18} aria-hidden />
    </button>
  )
}

export default function DocsLayout({
  title,
  description,
  toc,
  children,
}: {
  title: string
  description?: string
  /** 本頁目錄（錨點） */
  toc?: TocItem[]
  children: ReactNode
}) {
  const pathname = usePathname() ?? '/docs'
  const ids = toc?.map((t) => t.id) ?? []
  const active = useActiveSection(ids)
  const hasToc = ids.length > 0
  const chapter = NAV.findIndex((item) => item.href === pathname) + 1

  // 手機上目錄是橫向捲動的列：把目前的章節捲到中央。只動這一列的橫向位置，頁面本身不跟著捲。
  const navList = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const list = navList.current
    const current = list?.querySelector('[aria-current="page"]')
    if (!list || !current) return
    const listBox = list.getBoundingClientRect()
    const box = current.getBoundingClientRect()
    list.scrollLeft += box.left - listBox.left - (listBox.width - box.width) / 2
  }, [pathname])

  return (
    <div className="mx-auto w-full max-w-[100rem] px-4 py-8 md:px-8 md:py-12 2xl:px-12">
      <div
        className={`grid grid-cols-[minmax(0,1fr)] gap-8 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-10 2xl:gap-14 ${hasToc ? 'xl:grid-cols-[13rem_minmax(0,1fr)_14rem]' : ''}`}
      >
        <nav aria-label={t("文件")} className="min-w-0 lg:sticky lg:top-24 lg:self-start">
          <div className="mb-3 empty:hidden">
            <DocsSearch />
          </div>
          <ul ref={navList} className="-mx-4 flex gap-1 overflow-x-auto px-4 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
            {NAV.map((item, index) => {
              const isActive = pathname === item.href
              return (
                <li key={item.href} className="shrink-0">
                  <Link
                    href={item.href}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative flex items-center gap-2.5 whitespace-nowrap rounded-[10px] px-3 py-2 text-[0.9375rem] transition-[background-color,transform,color] duration-200 ${
                      isActive ? 'bg-surface font-semibold text-ink' : 'text-text-secondary hover:translate-x-1 hover:text-ink'
                    }`}
                  >
                    <span className="font-pixel text-[11px] text-text-muted" aria-hidden>
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    {item.label}
                    {isActive && (
                      <span className="ml-auto hidden font-pixel text-xs text-ember lg:inline" aria-hidden>
                        ◀
                      </span>
                    )}
                  </Link>
                </li>
              )
            })}
          </ul>
        </nav>

        <article className="min-w-0">
          <PagerTop pathname={pathname} />
          <header className="mb-4 border-b-2 border-dashed border-line pb-8">
            {chapter > 0 && <p className="mb-2 font-pixel text-[13px] text-ember">CHAPTER {String(chapter).padStart(2, '0')}</p>}
            <h1 className="text-4xl font-extrabold tracking-tight text-ink md:text-5xl">{title}</h1>
            {description && <p className="mt-3 max-w-3xl text-[1.0625rem] leading-relaxed text-text-secondary">{description}</p>}
          </header>
          <div className="doc-body">{children}</div>
          <PagerBottom pathname={pathname} />
        </article>

        {toc && toc.length > 0 && (
          <aside className="hidden xl:sticky xl:top-24 xl:block xl:self-start" aria-label={t("本頁內容")}>
            <ul className="relative space-y-0.5 border-l-2 border-dashed border-line">
              {toc.map((item) => {
                const isActive = active === item.id
                return (
                  <li key={item.id}>
                    <a
                      href={`#${item.id}`}
                      aria-current={isActive ? 'location' : undefined}
                      className={`-ml-px block border-l-[3px] py-1.5 pl-4 text-[0.9375rem] transition-all duration-200 ${
                        isActive ? 'border-brand font-semibold text-ink' : 'border-transparent text-text-muted hover:translate-x-0.5 hover:text-ink'
                      }`}
                    >
                      {item.label}
                    </a>
                  </li>
                )
              })}
            </ul>
          </aside>
        )}
      </div>
      <BackToTop />
    </div>
  )
}

/** 文件內的區塊標題（帶錨點） */
export function DocSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-b-2 border-dashed border-line py-10 last:border-b-0">
      <h2 className="mb-5 text-[1.625rem] font-extrabold tracking-tight text-ink">{title}</h2>
      <div className="space-y-5 text-base leading-[1.85] text-text-secondary">{children}</div>
    </section>
  )
}

/** 短的文字（日期、數值、名稱）不換行，避免「2026-10-14」或「33 秒」被拆成兩行 */
function isShort(cell: ReactNode): boolean {
  return typeof cell === 'string' && (cell.length <= 12 || /^\d{4}-\d{2}(-\d{2})?$/.test(cell))
}

/** 第一欄的「名稱（補充）」拆成兩行：名稱在上，補充以小字放在下一行 */
function FirstCell({ cell }: { cell: ReactNode }) {
  if (typeof cell === 'string') {
    const match = /^(.+?)（(.+)）$/.exec(cell)
    if (match) {
      return (
        <>
          <span className="block font-medium text-ink">{match[1]}</span>
          <span className="mt-0.5 block whitespace-nowrap text-xs text-text-muted">{match[2]}</span>
        </>
      )
    }
    return <span className="font-medium text-ink">{cell}</span>
  }
  return <>{cell}</>
}

/** 表格：柔和的細框與底色；過寬時只在表格內捲動。 */
export function DocTable({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-[16px] bg-surface">
      <table className="w-full min-w-[36rem] text-left text-[0.9375rem]">
        <thead className="bg-surface-muted">
          <tr>
            {head.map((cell) => (
              <th key={cell} className="whitespace-nowrap px-5 py-3 font-pixel text-[11px] font-normal uppercase tracking-[0.06em] text-text-muted">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y-2 divide-dashed divide-line">
          {rows.map((row, i) => (
            <tr key={i} className="transition-colors duration-150 hover:bg-surface-subtle">
              {row.map((cell, j) => (
                <td key={j} className={`px-5 py-3.5 align-top leading-relaxed text-text-secondary ${isShort(cell) ? 'whitespace-nowrap' : ''}`}>
                  {j === 0 ? <FirstCell cell={cell} /> : cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function Code({ children }: { children: ReactNode }) {
  return <code className="rounded-md bg-surface-muted px-1.5 py-0.5 font-mono text-[0.84em] text-ink">{children}</code>
}

/** 程式碼區塊：右上角有「複製」按鈕，複製完整內容。 */
export function CodeBlock({ code, label }: { code: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="overflow-hidden rounded-[14px] bg-ink-soft">
      <div className="flex items-center justify-between border-b-2 border-ink/40 px-4 py-2">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-[2px] bg-brand" aria-hidden />
          <span className="h-2.5 w-2.5 rounded-[2px] bg-marigold" aria-hidden />
          <span className="h-2.5 w-2.5 rounded-[2px] bg-sage" aria-hidden />
          <span className="ml-2 font-pixel text-[11px] text-on-dark">{label ?? ''}</span>
        </span>
        <span className="relative inline-flex">
          {copied && <PixelBurst count={8} radius={26} />}
          <button
          type="button"
          onClick={() =>
            navigator.clipboard.writeText(code).then(
              () => setCopied(true),
              () => undefined
            )
          }
          className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold transition-colors ${copied ? 'text-sage' : 'text-on-dark hover:bg-cream/10 hover:text-cream'}`}
          aria-label={copied ? t("已複製") : t("複製程式碼")}
        >
          {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          {copied ? t("已複製") : t("複製")}
          </button>
        </span>
      </div>
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[0.8125rem] leading-relaxed text-cream">
        <code>{code}</code>
      </pre>
    </div>
  )
}
