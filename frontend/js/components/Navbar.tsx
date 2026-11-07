'use client'
import { t } from '@/libs/i18n'

/** 官網頁首（N02 頂部導覽）：標誌、主要導覽、網路狀態、進入主控台與錢包。捲動時固定在頂端。 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Menu, X } from 'lucide-react'
import { navLinks } from '@/lang/zh-TW'
import BrandMark from '@/js/components/brand/BrandMark'
import NetworkStatus from '@/js/components/NetworkStatus'
import WalletControl from '@/js/components/WalletControl'
import LanguageSwitcher from '@/js/components/LanguageSwitcher'
import ThemeToggle from '@/js/components/ThemeToggle'
import { useStuck } from '@/libs/hooks/useStuck'

function isActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/'
  return pathname === href || pathname.startsWith(`${href}/`)
}

/** 文件頁的閱讀進度（0～100，以 5% 為一格），顯示在頂部列底部 */
function useReadingProgress(enabled: boolean): number {
  const [progress, setProgress] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const onScroll = () => {
      const doc = document.documentElement
      const max = doc.scrollHeight - doc.clientHeight
      setProgress(max > 0 ? Math.round((window.scrollY / max) * 20) * 5 : 0)
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [enabled])
  return progress
}

/** 導覽文字翻滾：滑過時向上翻一格，第二行帶橘色底線 */
function Roll({ children }: { children: string }) {
  return (
    <span className="roll">
      <span className="roll-in">
        <span>{children}</span>
        <span aria-hidden>{children}</span>
      </span>
    </span>
  )
}

export default function Navbar() {
  const pathname = usePathname() ?? '/'
  const [open, setOpen] = useState(false)
  const stuck = useStuck()
  const isDocs = pathname.startsWith('/docs')
  const progress = useReadingProgress(isDocs)

  const toggle = useRef<HTMLButtonElement>(null)

  // 換頁後收起行動版選單
  useEffect(() => setOpen(false), [pathname])

  // 行動版選單是頁首下方展開的導覽（不是蓋住頁面的對話框），不鎖焦點；按 Esc 收起並回到選單按鈕（FE-FIX-01）
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      toggle.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <header className="topbar sticky top-0 z-40" data-stuck={stuck}>
      {/* 文件區比一般頁面寬，頁首跟著對齊 */}
      <div
        className={`topbar-in relative flex min-h-14 flex-wrap items-center gap-x-6 gap-y-1 bg-surface-subtle md:max-[1099px]:py-2 ${
          isDocs ? 'mx-auto w-full max-w-[100rem] px-4 md:px-8 2xl:px-12' : 'page'
        }`}
      >
        <Link href="/" className="shrink-0" aria-label={t("Settle402 首頁")}>
          <BrandMark />
        </Link>

        <nav aria-label={t("主要導覽")} className="hidden md:block">
          <ul className="flex items-center gap-1">
            {navLinks.map((link) => {
              const active = isActive(pathname, link.href)
              return (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    aria-current={active ? 'page' : undefined}
                    className={`relative px-3 py-1.5 text-sm font-semibold transition-colors ${
                      active ? 'text-ink' : 'text-text-secondary hover:text-ink'
                    }`}
                  >
                    <Roll>{link.label}</Roll>
                    {active && <span className="absolute inset-x-3 -bottom-[7px] h-[3px] bg-brand" aria-hidden />}
                  </Link>
                </li>
              )
            })}
          </ul>
        </nav>

        {/* 語言切換：永遠在第一列、主導覽的右邊（STYLE_DESIGN §10） */}
        <div className="hidden items-center gap-2 md:flex">
          <LanguageSwitcher />
          <ThemeToggle />
        </div>

        {/* 寬螢幕與導覽同一列；768～1099px 時換到第二列靠右（語言切換會留在第一列） */}
        <div className="ml-auto flex items-center gap-2 md:max-[1099px]:basis-full md:max-[1099px]:justify-end">
          <span className="hidden md:inline-flex">
            <NetworkStatus />
          </span>
          <Link href="/console" className="btn-primary btn-sm hidden sm:inline-flex">
            {t("進入主控台")}<ArrowRight size={14} aria-hidden />
          </Link>
          <WalletControl />
          <span className="md:hidden">
            <LanguageSwitcher compact />
          </span>
          <span className="md:hidden">
            <ThemeToggle />
          </span>
          <button
            ref={toggle}
            type="button"
            className="btn-ghost !p-2 md:hidden"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-label={open ? t("關閉選單") : t("開啟選單")}
          >
            {open ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
        {isDocs && (
          <span className="absolute inset-x-4 bottom-0 h-1 rounded-full bg-surface-muted md:inset-x-8" aria-hidden>
            <span className="block h-1 rounded-full bg-brand transition-[width] duration-200 ease-[steps(4)]" style={{ width: `${progress}%` }} />
          </span>
        )}
      </div>

      {open && (
        <nav aria-label={t("主要導覽")} className="mt-1 rounded-b-[18px] bg-surface shadow-pop md:hidden">
          <ul className="page flex flex-col py-2">
            {navLinks.map((link) => {
              const active = isActive(pathname, link.href)
              return (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    aria-current={active ? 'page' : undefined}
                    className={`flex items-center justify-between rounded-md px-2 py-2.5 text-sm font-medium ${
                      active ? 'bg-surface-muted text-ink' : 'text-text-secondary'
                    }`}
                  >
                    {link.label}
                  </Link>
                </li>
              )
            })}
            <li className="px-2 pt-2 sm:hidden">
              <Link href="/console" className="btn-primary btn-sm w-full">
                {t("進入主控台")}</Link>
            </li>
            <li className="px-2 pt-3 lg:hidden">
              <NetworkStatus />
            </li>
          </ul>
        </nav>
      )}
    </header>
  )
}
