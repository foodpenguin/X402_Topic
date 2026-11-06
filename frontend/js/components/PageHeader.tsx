import type { ReactNode } from 'react'

type PageHeaderProps = {
  eyebrow?: string
  title: string
  description?: string
  /** 標題右側的操作（按鈕、狀態） */
  actions?: ReactNode
}

/** 應用程式頁面的標題列。 */
export default function PageHeader({ eyebrow, title, description, actions }: PageHeaderProps) {
  return (
    <div className="page pt-8 pb-6 md:pt-10">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          {eyebrow && <p className="eyebrow">{eyebrow}</p>}
          <h1 className="text-3xl font-extrabold tracking-tight text-ink md:text-[2.5rem] md:leading-[1.1]">{title}</h1>
          {description && <p className="max-w-2xl text-sm text-text-secondary">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  )
}
