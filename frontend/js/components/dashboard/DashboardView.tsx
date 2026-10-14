'use client'

/**
 * 主控台總覽（P01 指標儀表板）：Vault 餘額 → 常用操作 → 最近的憑證（點選看明細）＋ 最近的鏈上活動。
 * 完整清單在「支付憑證」與「鏈上活動」頁。環境不是 ready 時不送出任何業務查詢（TASK-FE-A1）。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowDownToLine, ArrowRight, ArrowUpFromLine, LogOut, Scale } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import CredentialDetail from '@/js/components/credentials/CredentialDetail'
import CredentialTable from '@/js/components/credentials/CredentialTable'
import ActivityTimeline from '@/js/components/dashboard/ActivityTimeline'
import BalanceOverview from '@/js/components/dashboard/BalanceOverview'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import Drawer from '@/js/components/ui/Drawer'
import type { Ticket } from '@/libs/api/types'
import { shortAddress } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useUserBalance, useUserExits, useUserMacaroonCount, useUserMacaroons, useUserTransactions } from '@/libs/hooks/useGatewayQueries'

const RECENT = 5
const ACTIVITY = 6

function withWatch(href: string, address: string | null, watch: boolean): string {
  return watch && address ? `${href}?address=${address}` : href
}

export default function DashboardView() {
  const c = useConsole()
  const watch = c.account.mode === 'watch'
  const [activityPage, setActivityPage] = useState(1)
  const [selected, setSelected] = useState<Ticket | null>(null)
  useEffect(() => {
    setActivityPage(1)
    setSelected(null)
  }, [c.address])

  const balance = useUserBalance(c.scope, c.address)
  const credentialTotal = useUserMacaroonCount(c.scope, c.address)
  const credentials = useUserMacaroons(c.scope, c.address, 1, RECENT, '')
  const activity = useUserTransactions(c.scope, c.address, activityPage, ACTIVITY)
  const exits = useUserExits(c.scope, c.address)
  const activeExit = exits.view.state === 'ready' ? exits.view.data.find((e) => e.status === 'ACTIVE') ?? null : null

  const list = credentials.view.state === 'ready' ? credentials.view.data.data : null
  const current = selected && list ? list.find((t) => t.macaroonId === selected.macaroonId) ?? selected : selected

  return (
    <>
      <PageHeader
        eyebrow="帳戶"
        title="總覽"
        description="Vault 中的 USDC、最近的支付憑證與鏈上活動。"
        actions={
          !watch && (
            <>
              <Link href="/withdraw" className="btn-secondary">
                <ArrowUpFromLine size={16} aria-hidden />
                出金
              </Link>
              <Link href="/deposit" className="btn-primary">
                <ArrowDownToLine size={16} aria-hidden />
                入金
              </Link>
            </>
          )
        }
      />

      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        {activeExit && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <LogOut size={16} aria-hidden />
            <span className="flex-1">這個帳戶有進行中的鏈上退出（Exit）。完成或取消前，Gateway 不會為此帳戶簽發新憑證或出金。</span>
            <Link href={withWatch('/exit', c.address, watch)} className="font-medium underline underline-offset-2">
              查看 Exit
            </Link>
          </div>
        )}

        <BalanceOverview balance={balance} credentialTotal={credentialTotal} waiting={c.waiting} />

        <div className="grid grid-cols-1 gap-6 2xl:grid-cols-[minmax(0,1fr)_26rem]">
          <CredentialTable
            role="user"
            query={credentials}
            nowSec={c.nowSec}
            selectedId={current?.macaroonId ?? null}
            onSelect={setSelected}
            idleMessage={c.idleMessage}
            waiting={c.waiting}
            title="最近的支付憑證"
            description="點選任一列查看時間線與結算。"
            showPagination={false}
            headerAction={
              <Link href={withWatch('/credentials', c.address, watch)} className="btn-ghost btn-sm">
                全部
                <ArrowRight size={14} aria-hidden />
              </Link>
            }
          />
          <div className="space-y-6">
            <ActivityTimeline
              query={activity}
              address={c.address}
              page={activityPage}
              onPageChange={setActivityPage}
              nowSec={c.nowSec}
              explorer={c.explorer}
              idleMessage={c.idleMessage}
              waiting={c.waiting}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Link href={withWatch('/exit', c.address, watch)} className="card card-interactive card-body group">
            <p className="flex items-center justify-between text-sm font-medium text-ink">
              鏈上退出
              <ArrowRight size={14} className="text-text-muted transition-transform group-hover:translate-x-0.5" aria-hidden />
            </p>
            <p className="mt-1 text-xs text-text-muted">Gateway 失聯時，不需要它也能領回餘額。</p>
          </Link>
          <Link href={withWatch('/disputes', c.address, watch)} className="card card-interactive card-body group">
            <p className="flex items-center justify-between text-sm font-medium text-ink">
              <span className="flex items-center gap-2">
                <Scale size={15} aria-hidden />
                支付爭議
              </span>
              <ArrowRight size={14} className="text-text-muted transition-transform group-hover:translate-x-0.5" aria-hidden />
            </p>
            <p className="mt-1 text-xs text-text-muted">結算上鏈後 72 小時內可提出。</p>
          </Link>
          <SyncStatus result={c.envResult} />
        </div>
      </div>

      <Drawer
        open={current !== null}
        title="憑證明細"
        subtitle={current ? `付給 ${shortAddress(current.providerAddress)}` : undefined}
        onClose={() => setSelected(null)}
      >
        {current && (
          <CredentialDetail ticket={current} role="user" nowSec={c.nowSec} params={c.params} explorer={c.explorer} env={c.env} canSign={c.canSign} />
        )}
      </Drawer>
    </>
  )
}
