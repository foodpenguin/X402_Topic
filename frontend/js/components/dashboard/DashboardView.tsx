'use client'
import { t } from '@/libs/i18n'

/**
 * 主控台總覽（P01 指標儀表板）：Vault 餘額 → 常用操作 → 最近的憑證（點選看明細）＋ 最近的鏈上活動。
 * 完整清單在「支付憑證」與「鏈上活動」頁。環境不是 ready 時不送出任何業務查詢（TASK-FE-A1）。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowDownToLine, ArrowRight, ArrowUpFromLine, LogOut } from 'lucide-react'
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
        title={t("總覽")}
        help="/docs#concepts"
        actions={
          !watch && (
            <>
              <Link href="/withdraw" className="btn-secondary">
                <ArrowUpFromLine size={16} aria-hidden />
                {t("出金")}</Link>
              <Link href="/deposit" className="btn-primary">
                <ArrowDownToLine size={16} aria-hidden />
                {t("入金")}</Link>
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
          <div className="flex flex-wrap items-center gap-3 rounded-[12px] bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <LogOut size={16} aria-hidden />
            <span className="flex-1">{t("有進行中的 Exit，暫停簽發與出金。")}</span>
            <Link href={withWatch('/exit', c.address, watch)} className="font-medium underline underline-offset-2">
              {t("查看 Exit")}</Link>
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
            title={t("最近的支付憑證")}
            showPagination={false}
            headerAction={
              <Link href={withWatch('/credentials', c.address, watch)} className="btn-ghost btn-sm">
                {t("全部")}<ArrowRight size={14} aria-hidden />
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

        <SyncStatus result={c.envResult} />
      </div>

      <Drawer
        open={current !== null}
        code="CREDENTIAL"
        title={t("憑證明細")}
        subtitle={current ? t("付給 {0}", shortAddress(current.providerAddress)) : undefined}
        onClose={() => setSelected(null)}
      >
        {current && (
          <CredentialDetail ticket={current} role="user" nowSec={c.nowSec} params={c.params} explorer={c.explorer} env={c.env} canSign={c.canSign} />
        )}
      </Drawer>
    </>
  )
}
