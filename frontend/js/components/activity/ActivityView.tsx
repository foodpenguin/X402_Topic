'use client'

/** 鏈上活動（P06 事件時間軸）：Indexer 鏡像的入金、逐筆結算、出金與 Exit。 */
import { useEffect, useState } from 'react'
import AccountBar from '@/js/components/account/AccountBar'
import ActivityTimeline from '@/js/components/dashboard/ActivityTimeline'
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
        eyebrow="帳戶"
        title="鏈上活動"
        description="只列出已由 Indexer 依 safe 區塊套用的鏈上事件。鏈下的圈存與用量回報在「支付憑證」。"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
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
          <aside className="space-y-4">
            <SyncStatus result={c.envResult} />
            <div className="card card-body space-y-2 text-xs text-text-secondary">
              <p className="font-medium text-ink">怎麼讀這條時間軸</p>
              <p>入金與出金是你自己的交易；結算是供應商或 Gateway 代送的逐筆結算，付款人看到扣款總額，供應商看到扣除手續費後的入帳。</p>
              <p>Exit 是不經 Gateway 的鏈上退出，領回時會出現在這裡。</p>
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}
