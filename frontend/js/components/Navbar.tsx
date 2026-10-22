'use client'

/** 官網頁首（N02 頂部導覽）：標誌、主要導覽、網路狀態、進入主控台與錢包。捲動時固定在頂端。 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { ArrowRight, Menu, X } from 'lucide-react'
import { navLinks } from '@/lang/zh-TW'
import BrandMark from '@/js/components/brand/BrandMark'
import NetworkStatus from '@/js/components/NetworkStatus'
import WalletControl from '@/js/components/WalletControl'

function isActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/'
  return pathname === href || pathname.startsWith(`${href}/`)
}

export default function Navbar() {
  const pathname = usePathname() ?? '/'
  const [open, setOpen] = useState(false)

  // 換頁後收起行動版選單
  useEffect(() => setOpen(false), [pathname])

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-surface/90 backdrop-blur supports-[backdrop-filter]:bg-surface/80">
      {/* 文件區比一般頁面寬，頁首跟著對齊 */}
      <div
        className={`flex h-14 items-center gap-6 ${
          pathname.startsWith('/docs') ? 'mx-auto w-full max-w-[100rem] px-4 md:px-8 2xl:px-12' : 'page'
        }`}
      >
        <Link href="/" className="shrink-0" aria-label="Settle402 首頁">
          <BrandMark />
        </Link>

        <nav aria-label="主要導覽" className="hidden md:block">
          <ul className="flex items-center gap-1">
            {navLinks.map((link) => {
              const active = isActive(pathname, link.href)
              return (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    aria-current={active ? 'page' : undefined}
                    className={`relative rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                      active ? 'text-ink' : 'text-text-muted hover:text-ink'
                    }`}
                  >
                    {link.label}
                    {active && <span className="absolute inset-x-3 -bottom-[13px] h-0.5 rounded-full bg-brand" aria-hidden />}
                  </Link>
                </li>
              )
            })}
          </ul>
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <span className="hidden lg:inline-flex">
            <NetworkStatus />
          </span>
          <Link href="/dashboard" className="btn-primary btn-sm hidden sm:inline-flex">
            進入主控台
            <ArrowRight size={14} aria-hidden />
          </Link>
          <WalletControl />
          <button
            type="button"
            className="btn-ghost !p-2 md:hidden"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-label={open ? '關閉選單' : '開啟選單'}
          >
            {open ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </div>

      {open && (
        <nav aria-label="主要導覽" className="border-t border-line bg-surface md:hidden">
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
              <Link href="/dashboard" className="btn-primary btn-sm w-full">
                進入主控台
              </Link>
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
