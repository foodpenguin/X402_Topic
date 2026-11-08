import type { ReactNode } from 'react'
import Link from 'next/link'
import { CircleHelp } from 'lucide-react'
import { t } from '@/libs/i18n'

type PageHeaderProps = {
  eyebrow?: string
  title: string
  description?: string
  /** 標題右側的操作（按鈕、狀態） */
  actions?: ReactNode
  /** 標題旁的說明圖示連到的文件段落（FE-UX-01），例如 /docs/whitepaper#exit */
  help?: string
}

/** 應用程式頁面的標題列。 */
export default function PageHeader({ eyebrow, title, description, actions, help }: PageHeaderProps) {
  return (
    <div className="page pt-8 pb-6 md:pt-10">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          {eyebrow && <p className="eyebrow">{eyebrow}</p>}
          <div className="flex items-center gap-2.5">
            <h1 className="text-3xl font-extrabold tracking-tight text-ink md:text-[2.5rem] md:leading-[1.1]">{title}</h1>
            {help && (
              <Link
                href={help}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-muted text-text-secondary transition-colors hover:bg-line hover:text-ink"
                aria-label={t("{0}的說明文件", title)}
                title={t("{0}的說明文件", title)}
              >
                <CircleHelp size={17} aria-hidden />
              </Link>
            )}
          </div>
          {description && <p className="max-w-2xl text-sm text-text-secondary">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </div>
  )
}
