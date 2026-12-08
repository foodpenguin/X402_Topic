'use client'
import { t } from '@/libs/i18n'

/** 鏈上活動（事件時間軸）：Indexer 鏡像的入金、逐筆結算、出金與 Exit；下方是代送請求的進度。 */
import { useEffect, useState } from 'react'
import AccountBar from '@/js/components/account/AccountBar'
import ActivityTimeline from '@/js/components/dashboard/ActivityTimeline'
import RelayHistory from '@/js/components/activity/RelayHistory'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { useConsole } from '@/libs/hooks/useConsole'
import { useUserTransactions } from '@/libs/hooks/useGatewayQueries'

const PAGE_SIZE = 20

export default function ActivityView() {
  const c = useConsole()
  const [page, setPage] = useState(1)
  useEffect(() => setPage(1), [c.address])
  const activity = useUserTransactions(c.scope, c.address, page, PAGE_SIZE)

  return (
    <>
      <PageHeader
        title={t("鏈上活動")}
        description={t("入金、逐筆結算、出金與 Exit 的時間軸，以及 Gateway 代送請求的進度。")}
        help="/docs/guide#activity"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="min-w-0 space-y-6">
            <ActivityTimeline
              query={activity}
              address={c.address}
              page={page}
              onPageChange={setPage}
              nowSec={c.nowSec}
              explorer={c.explorer}
              idleMessage={c.idleMessage}
              waiting={c.waiting}
            />
            <RelayHistory scope={c.scope} address={c.address} nowSec={c.nowSec} idleMessage={c.idleMessage} waiting={c.waiting} />
          </div>
          <aside className="space-y-4">
            <SyncStatus result={c.envResult} />
          </aside>
        </div>
      </div>
    </>
  )
}
