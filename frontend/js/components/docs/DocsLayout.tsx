'use client'

/** 文件區的版面：左側目錄、右側內容。內容取自 Backend/docs 的技術文件。 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import type { ReactNode } from 'react'

const NAV = [
  { href: '/docs', label: '概覽' },
  { href: '/docs/whitepaper', label: '協議說明' },
  { href: '/docs/api', label: 'API 參考' },
  { href: '/docs/audit', label: '安全與審查' },
  { href: '/blog', label: '更新紀錄' },
]

export default function DocsLayout({
  title,
  description,
  toc,
  children,
}: {
  title: string
  description?: string
  /** 本頁目錄（錨點） */
  toc?: { id: string; label: string }[]
  children: ReactNode
}) {
  const pathname = usePathname() ?? '/docs'
  return (
    <div className="page grid gap-10 py-10 lg:grid-cols-[11rem_minmax(0,1fr)] xl:grid-cols-[11rem_minmax(0,1fr)_11rem]">
      <nav aria-label="文件" className="lg:sticky lg:top-20 lg:self-start">
        <p className="eyebrow mb-3">文件</p>
        <ul className="flex flex-wrap gap-1 lg:flex-col">
          {NAV.map((item) => {
            const active = pathname === item.href
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  className={`block rounded-md px-3 py-1.5 text-sm ${
                    active ? 'bg-surface-muted font-medium text-ink' : 'text-text-secondary hover:text-ink'
                  }`}
                >
                  {item.label}
                </Link>
              </li>
            )
          })}
        </ul>
      </nav>

      <article className="min-w-0">
        <header className="mb-8 border-b border-line pb-6">
          <h1 className="text-3xl font-semibold tracking-tight text-ink">{title}</h1>
          {description && <p className="mt-2 max-w-2xl text-text-secondary">{description}</p>}
        </header>
        <div className="doc-body">{children}</div>
      </article>

      {toc && toc.length > 0 && (
        <aside className="hidden xl:sticky xl:top-20 xl:block xl:self-start">
          <p className="eyebrow mb-3">本頁內容</p>
          <ul className="space-y-1.5 border-l border-line">
            {toc.map((item) => (
              <li key={item.id}>
                <a href={`#${item.id}`} className="-ml-px block border-l border-transparent pl-3 text-sm text-text-muted hover:border-ink hover:text-ink">
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </div>
  )
}

/** 文件內的區塊標題（帶錨點） */
export function DocSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 border-b border-line py-8 first:pt-0 last:border-b-0">
      <h2 className="mb-4 text-xl font-semibold tracking-tight text-ink">{title}</h2>
      <div className="space-y-4 text-[0.9375rem] leading-relaxed text-text-secondary">{children}</div>
    </section>
  )
}

/** 簡單表格 */
export function DocTable({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-line">
      <table className="w-full min-w-[32rem] text-left text-sm">
        <thead className="bg-surface-subtle">
          <tr>
            {head.map((cell) => (
              <th key={cell} className="border-b border-line px-4 py-2.5 text-xs font-semibold text-text-muted">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line bg-surface">
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => (
                <td key={j} className="px-4 py-2.5 align-top text-text-secondary">
                  {cell}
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
  return <code className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[0.8125rem] text-ink">{children}</code>
}
