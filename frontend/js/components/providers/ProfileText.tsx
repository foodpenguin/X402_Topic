'use client'
import { t } from '@/libs/i18n'

/**
 * 供應商自填商家資料的顯示元件（供應商目錄與註冊頁共用）。
 * 內容是不可信的文字：一律當成純文字渲染（React 預設轉義，不用 innerHTML）。
 */
import { useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { needsClamp } from '@/libs/provider-display'
import { PROFILE_LIMITS, safeWebsite } from '@/libs/provider-profile'

/** 多行文字：保留換行，過長時收合並可展開 */
export function ClampedText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const long = needsClamp(text)
  return (
    <div>
      <p className={`whitespace-pre-line break-words text-sm text-ink ${long && !open ? 'line-clamp-6' : ''}`}>{text}</p>
      {long && (
        <button type="button" className="mt-1 text-xs font-medium text-text-secondary underline underline-offset-2 hover:text-ink" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? t("收合") : t("展開全部")}
        </button>
      )}
    </div>
  )
}

/** 官網：通過 https 驗證才是連結（顯示主機名）；其餘只顯示文字 */
export function Website({ value }: { value: string }) {
  const site = safeWebsite(value)
  if (!site) return <span className="break-all text-text-secondary">{value.slice(0, PROFILE_LIMITS.websiteMax)}</span>
  return (
    <a
      href={site.href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="inline-flex max-w-full items-center gap-1 break-all font-medium text-ink underline underline-offset-2 hover:text-text-secondary"
    >
      {site.host}
      <ExternalLink size={13} aria-hidden className="shrink-0" />
      <span className="sr-only">{t("（在新分頁開啟）")}</span>
    </a>
  )
}
