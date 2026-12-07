'use client'
import { t } from '@/libs/i18n'

/**
 * 主控台外層（左側固定導覽＋響應式抽屜）。
 *
 *   桌面（≥1024px）：左側固定 240px 側欄，可收合為 64px 圖示軌道（記在 localStorage，只是個人偏好）。
 *   手機與平板：側欄改為抽屜，從左側滑出；開啟時 Tab 只在抽屜內循環，換頁、按 Esc 或點遮罩即關閉，關閉後焦點回到選單按鈕。
 *
 * 外層只負責導覽與全域工具（網路狀態、錢包）；各頁的標題與操作在內容區的 PageHeader。
 * 唯讀檢視（?address=）在主控台內換頁時保留，避免切到別頁就變回錢包的資料。
 *
 * 側欄的「供應商」群組只給供應商：依 Gateway 的鏡像判斷目前錢包是不是供應商（libs/hooks/useProviderIdentity.ts）；
 * 不是供應商只留一個「成為供應商」；還不知道或查詢失敗時先不顯示。這只決定導覽，供應商頁面仍可用網址進入。
 */
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { useFocusTrap } from '@/libs/hooks/useFocusTrap'
import ThemeToggle from '@/js/components/ThemeToggle'
import {
  Activity,
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  BadgeCheck,
  BookOpen,
  ClipboardCheck,
  FileCheck2,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Repeat,
  Scale,
  Server,
  X,
  type LucideIcon,
} from 'lucide-react'
import BrandMark from '@/js/components/brand/BrandMark'
import NetworkStatus from '@/js/components/NetworkStatus'
import WalletControl from '@/js/components/WalletControl'
import LanguageSwitcher from '@/js/components/LanguageSwitcher'
import { isAddressLike } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useApprovalCount } from '@/libs/hooks/useApprovalCount'
import { useConsoleRole } from '@/libs/hooks/useConsoleRole'
import { useProviderIdentity } from '@/libs/hooks/useProviderIdentity'
import { useStuck } from '@/libs/hooks/useStuck'
import { countBadgeText, type OpenCount } from '@/libs/approval-count'
import { PROVIDER_HOME, visibleNavGroups } from '@/libs/console-nav'
import { becomeProviderNav, consoleNav, type ConsoleIcon, type ConsoleNavItem } from '@/lang/zh-TW'

const ICONS: Record<ConsoleIcon, LucideIcon> = {
  overview: LayoutDashboard,
  credentials: FileCheck2,
  activity: Activity,
  agentService: Plug,
  approvals: ClipboardCheck,
  deposit: ArrowDownToLine,
  withdraw: ArrowUpFromLine,
  exit: LogOut,
  disputes: Scale,
  provider: Server,
  settings: BadgeCheck,
  evidence: Archive,
  integration: BookOpen,
}

const COLLAPSE_KEY = 'settle402:sidebar-collapsed'

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSE_KEY) === '1'
  } catch {
    return false
  }
}

function writeCollapsed(value: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSE_KEY, value ? '1' : '0')
  } catch {
    // 無法儲存只是不記住偏好
  }
}

/** 目前頁面對應的導覽項目：取最長的相符路徑（/provider-dashboard/settings 優先於 /provider-dashboard）。 */
export function activeNavItem(pathname: string): ConsoleNavItem | null {
  let best: ConsoleNavItem | null = null
  for (const group of consoleNav) {
    for (const item of group.items) {
      const match = pathname === item.href || pathname.startsWith(`${item.href}/`)
      if (match && (!best || item.href.length > best.href.length)) best = item
    }
  }
  return best
}

/** 目前頁面屬於供應商群組（最後一組）時回傳那一組，否則 null */
function activeProviderGroup(pathname: string) {
  const item = activeNavItem(pathname)
  const group = consoleNav[consoleNav.length - 1]
  return item && group && group.items.some((i) => i.href === item.href) ? { group, item } : null
}

function NavLinks({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const pathname = usePathname() ?? '/'
  const params = useSearchParams()
  const watch = params?.get('address')?.trim() ?? ''
  const suffix = isAddressLike(watch) ? `?address=${watch}` : ''
  const active = activeNavItem(pathname)
  // 供應商群組只給供應商；入口頁選了「供應商」時排在最前面（只是排序偏好）
  const { role } = useConsoleRole()
  const { lookup } = useProviderIdentity()
  // 確定沒有錢包（未登入、無法登入、登入了但沒有錢包）時不是「還不知道」：顯示「成為供應商」入口
  const wallet = useActiveWallet()
  const noWallet = wallet.status === 'disconnected' || wallet.status === 'unavailable' || wallet.status === 'no-wallet'
  // 人在供應商頁面時，側欄要讓人看得到自己在哪：
  //   身分還在判斷或查詢失敗 → 先顯示完整的供應商群組（只是導覽，不是權限），判斷出不是供應商後再收成「成為供應商」；
  //   確定不是供應商（或沒有錢包）→ 「成為供應商」之外，把目前這一頁也列出並高亮
  const here = activeProviderGroup(pathname)
  const navLookup = noWallet ? 'none' : (lookup === 'loading' || lookup === 'unknown') && here ? 'provider' : lookup
  const groups = visibleNavGroups(consoleNav, becomeProviderNav, navLookup, role).map((g) =>
    here && g.group === here.group.group && g.items.length === 1 && g.items[0].href === becomeProviderNav.href && here.item.href !== becomeProviderNav.href
      ? { ...g, items: [g.items[0], here.item] }
      : g
  )
  // 待簽付款的進行中件數：只有已登入代理服務時才有值
  const approvalCount = useApprovalCount()

  return (
    <nav aria-label={t("主控台")} className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
      {groups.map((group) => (
        <div key={group.group}>
          {collapsed ? (
            <div className="mx-2 mb-2 border-t-2 border-dashed border-line" aria-hidden />
          ) : (
            <p className="eyebrow mb-1.5 px-2">{group.group}</p>
          )}
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const Icon = ICONS[item.icon]
              const isActive = active?.href === item.href
              return (
                <li key={item.href}>
                  <Link
                    href={`${item.href}${suffix}`}
                    onClick={onNavigate}
                    aria-current={isActive ? 'page' : undefined}
                    title={collapsed ? item.label : undefined}
                    className={`group relative flex items-center gap-3 rounded-[10px] px-2.5 py-2 text-sm transition-[background-color,transform] duration-200 ${
                      isActive ? 'bg-brand font-semibold text-ink' : 'text-text-secondary hover:translate-x-[3px] hover:bg-surface-muted hover:text-ink'
                    } ${collapsed ? 'mx-auto h-11 w-11 justify-center !px-0 hover:!translate-x-0' : ''}`}
                  >
                    <Icon size={20} className={`shrink-0 ${isActive ? 'text-ink' : 'text-text-muted group-hover:text-ink'}`} aria-hidden />
                    {collapsed ? <span className="sr-only">{item.label}</span> : <span className="truncate">{item.label}</span>}
                    {item.href === '/approvals' && approvalCount !== null && approvalCount.count > 0 && (
                      <ApprovalBadge count={approvalCount} collapsed={collapsed} />
                    )}
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </nav>
  )
}

/** 待簽付款旁的件數：展開時靠右的小徽章；收合時是圖示角落的小圓點加數字，並以螢幕閱讀器文字說明 */
function ApprovalBadge({ count, collapsed }: { count: OpenCount; collapsed: boolean }) {
  const text = countBadgeText(count)
  const label = count.atLeast ? t("至少 {0} 件待處理", count.count) : t("{0} 件待處理", count.count)
  return (
    <span
      className={`inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-ink px-1.5 text-2xs font-bold leading-5 text-surface ${
        collapsed ? 'absolute -right-0.5 -top-0.5 min-w-[1rem] px-1 leading-4' : 'ml-auto'
      }`}
      title={label}
    >
      <span aria-hidden>{text}</span>
      <span className="sr-only">{label}</span>
    </span>
  )
}

function SidebarFooter({ collapsed }: { collapsed: boolean }) {
  if (collapsed) return null
  return (
    <div className="space-y-3 border-t-2 border-dashed border-line px-5 py-4">
      {/* 回到入口頁重新選身分；switch=1 讓入口頁不自動導回來 */}
      <Link href="/console?switch=1" className="flex items-center gap-1.5 text-2xs text-text-muted hover:text-ink">
        <Repeat size={12} aria-hidden />
        {t("切換身分")}
      </Link>
      <Link href="/docs/about" className="block text-2xs leading-relaxed text-text-muted hover:text-ink">
        {t("研究計畫原型 · 測試網")}
      </Link>
    </div>
  )
}

export default function ConsoleShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/'
  const [collapsed, setCollapsed] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerPanel = useRef<HTMLDivElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  useFocusTrap(drawerPanel, drawerOpen)

  useEffect(() => setCollapsed(readCollapsed()), [])
  useEffect(() => setDrawerOpen(false), [pathname])

  useEffect(() => {
    if (!drawerOpen) return
    drawerPanel.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
      // 關閉後（Esc、遮罩、關閉鈕、點選單換頁）焦點回到選單按鈕；焦點已被移到別處時不搶
      const active = document.activeElement
      if (!active || active === document.body || drawerPanel.current?.contains(active)) menuButton.current?.focus()
    }
  }, [drawerOpen])

  const toggleCollapsed = () => {
    setCollapsed((value) => {
      writeCollapsed(!value)
      return !value
    })
  }

  const current = activeNavItem(pathname)
  const providerCrumb = activeProviderGroup(pathname)
  const stuck = useStuck()

  return (
    <div className="min-h-screen" data-sidebar={collapsed ? 'collapsed' : 'expanded'}>
      {/* 桌面側欄 */}
      <aside
        className={`fixed inset-y-0 left-0 z-30 hidden flex-col bg-surface transition-[width] duration-[240ms] ease-out lg:flex ${
          collapsed ? 'w-[var(--sidebar-w-collapsed)]' : 'w-[var(--sidebar-w)]'
        }`}
      >
        <div className={`flex h-[var(--topbar-h)] items-center ${collapsed ? 'justify-center px-2' : 'px-5'}`}>
          <Link href="/" aria-label={t("Settle402 首頁")}>
            <BrandMark iconOnly={collapsed} />
          </Link>
        </div>
        <Suspense fallback={<div className="flex-1" />}>
          <NavLinks collapsed={collapsed} />
        </Suspense>
        <SidebarFooter collapsed={collapsed} />
        <button
          type="button"
          onClick={toggleCollapsed}
          className={`flex h-10 items-center gap-2 border-t-2 border-dashed border-line text-xs text-text-muted hover:bg-surface-muted hover:text-ink ${
            collapsed ? 'justify-center' : 'px-5'
          }`}
          aria-label={collapsed ? t("展開側欄") : t("收合側欄")}
          aria-pressed={collapsed}
        >
          {collapsed ? <PanelLeftOpen size={20} className="shrink-0" aria-hidden /> : <PanelLeftClose size={18} className="shrink-0" aria-hidden />}
          {!collapsed && t("收合")}
        </button>
      </aside>

      {/* 手機抽屜 */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label={t("主控台選單")}>
          <div className="animate-overlay absolute inset-0 bg-scrim/30" onClick={() => setDrawerOpen(false)} aria-hidden />
          <div ref={drawerPanel} tabIndex={-1} className="animate-drawer-left absolute inset-y-0 left-0 flex w-[min(80vw,var(--sidebar-w))] flex-col rounded-r-[20px] bg-surface shadow-pop outline-none">
            <div className="flex h-[var(--topbar-h)] items-center justify-between px-4">
              <Link href="/" aria-label={t("Settle402 首頁")}>
                <BrandMark />
              </Link>
              <button type="button" className="btn-ghost !p-2" onClick={() => setDrawerOpen(false)} aria-label={t("關閉選單")}>
                <X size={18} />
              </button>
            </div>
            <Suspense fallback={<div className="flex-1" />}>
              <NavLinks collapsed={false} onNavigate={() => setDrawerOpen(false)} />
            </Suspense>
            <div className="border-t-2 border-dashed border-line px-4 py-3">
              <NetworkStatus />
            </div>
            <SidebarFooter collapsed={false} />
          </div>
        </div>
      )}

      <div className={`transition-[padding] duration-[240ms] ease-out ${collapsed ? 'lg:pl-[var(--sidebar-w-collapsed)]' : 'lg:pl-[var(--sidebar-w)]'}`}>
        <header className="topbar sticky top-0 z-20" data-stuck={stuck}>
          <div className="topbar-in flex h-[var(--topbar-h)] items-center gap-3 bg-surface-subtle px-4 md:px-6">
          <button ref={menuButton} type="button" className="btn-ghost -ml-2 !p-2 lg:hidden" onClick={() => setDrawerOpen(true)} aria-label={t("開啟選單")} aria-expanded={drawerOpen}>
            <Menu size={20} />
          </button>
          <Link href="/" className="lg:hidden" aria-label={t("Settle402 首頁")}>
            <BrandMark iconOnly />
          </Link>
          <p className="hidden min-w-0 truncate text-sm text-text-muted sm:block">
            {t("主控台")}{current && (
              <>
                <span className="mx-2 text-line-strong" aria-hidden>/</span>
                {providerCrumb && (
                  <>
                    {providerCrumb.item.href === PROVIDER_HOME ? (
                      <span>{providerCrumb.group.group}</span>
                    ) : (
                      <Link href={PROVIDER_HOME} className="hover:text-ink hover:underline">{providerCrumb.group.group}</Link>
                    )}
                    <span className="mx-2 text-line-strong" aria-hidden>/</span>
                  </>
                )}
                <span className="font-medium text-ink">{current.label}</span>
              </>
            )}
          </p>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden md:inline-flex">
              <NetworkStatus />
            </span>
            <WalletControl />
            <span className="hidden sm:inline-flex">
              <LanguageSwitcher />
            </span>
            <span className="sm:hidden">
              <LanguageSwitcher compact />
            </span>
            <ThemeToggle />
          </div>
          </div>
        </header>
        <main className="pb-16">{children}</main>
      </div>
    </div>
  )
}
