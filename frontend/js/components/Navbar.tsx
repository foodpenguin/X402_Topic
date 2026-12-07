'use client'
import { t } from '@/libs/i18n'

/** 官網頁首（頂部導覽）：標誌、主要導覽、語言與主題、進入主控台與錢包。捲動時固定在頂端；網路與同步狀態只在主控台顯示。 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Menu, X } from 'lucide-react'
import { navLinks } from '@/lang/zh-TW'
import BrandMark from '@/js/components/brand/BrandMark'
import WalletControl from '@/js/components/WalletControl'
import LanguageSwitcher from '@/js/components/LanguageSwitcher'
import ThemeToggle from '@/js/components/ThemeToggle'
import { useConsoleHome } from '@/libs/hooks/useConsoleHome'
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
  const header = useRef<HTMLElement>(null)

  // 錢包已連線且選過身分時，「主控台」直接連到該身分的首頁；否則連到選身分頁
  const { home } = useConsoleHome()
  const consoleHref = home.kind === 'go' ? home.href : '/console'

  // 換頁後收起行動版選單
  useEffect(() => setOpen(false), [pathname])

  // 行動版選單是頁首下方展開的導覽（不是蓋住頁面的對話框），不鎖焦點。
  // 按 Esc 收起並回到選單按鈕；捲動頁面或點選選單以外的地方也會收起，才不會停在內容上方蓋住文字。
  useEffect(() => {
    if (!open) return
    const startY = window.scrollY
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      toggle.current?.focus()
    }
    const onScroll = () => {
      if (Math.abs(window.scrollY - startY) > 24) setOpen(false)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && header.current?.contains(target)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, { passive: true })
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  return (
    <header ref={header} className="topbar sticky top-0 z-40" data-stuck={stuck}>
      {/* 文件區比一般頁面寬，頁首跟著對齊 */}
      {/*
        單列、固定 56px 高、全部垂直置中（2026-11-15 依使用者確認的預覽調整）。
        左：品牌＋主導覽；右：語言、主題 | 進入主控台、錢包（參考 Microsoft：工具類在右側，帳號在最右）。
        平板寬度（768–1099px）不換行：語言縮成「中／EN」、按鈕文字縮短。
      */}
      <div
        className={`topbar-in relative flex h-14 items-center gap-3 bg-surface-subtle ${
          isDocs ? 'mx-auto w-full max-w-[100rem] px-4 md:px-8 2xl:px-12' : 'page'
        }`}
      >
        <Link href="/" className="flex shrink-0 items-center" aria-label={t("Settle402 首頁")}>
          {/* 400px 以下（小手機）只放圖示，右側的語言、主題、錢包與選單才放得下 */}
          <span className="min-[400px]:hidden">
            <BrandMark iconOnly />
          </span>
          <span className="hidden min-[400px]:inline-flex">
            <BrandMark />
          </span>
        </Link>

        <nav aria-label={t("主要導覽")} className="ml-2 hidden md:block lg:ml-4">
          <ul className="flex items-center gap-1">
            {navLinks.map((link) => {
              const active = isActive(pathname, link.href)
              return (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    aria-current={active ? 'page' : undefined}
                    className={`relative flex h-9 items-center px-3 text-sm font-semibold transition-colors ${
                      active ? 'text-ink' : 'text-text-secondary hover:text-ink'
                    }`}
                  >
                    <Roll>{link.label}</Roll>
                    {active && <span className="absolute inset-x-3 bottom-0 h-[3px] bg-brand" aria-hidden />}
                  </Link>
                </li>
              )
            })}
          </ul>
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
          <span className="hidden min-[1100px]:inline-flex">
            <LanguageSwitcher />
          </span>
          <span className="inline-flex min-[1100px]:hidden">
            <LanguageSwitcher compact />
          </span>
          <ThemeToggle />
          <span className="mx-1 hidden h-5 w-px bg-line-strong md:block" aria-hidden />
          <Link href={consoleHref} className="btn-primary btn-sm hidden h-9 sm:inline-flex">
            <span className="min-[1100px]:hidden">{t("主控台")}</span>
            <span className="hidden min-[1100px]:inline">{t("進入主控台")}</span>
            <ArrowRight size={14} aria-hidden />
          </Link>
          <WalletControl />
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
              <Link href={consoleHref} className="btn-primary btn-sm w-full">
                {t("進入主控台")}</Link>
            </li>
          </ul>
        </nav>
      )}
    </header>
  )
}
