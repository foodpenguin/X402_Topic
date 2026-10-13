'use client'

/**
 * 帳戶總覽：餘額（指標摘要）→ 支付憑證（摺疊詳情）＋ 鏈上活動（時間軸）。
 * 環境不是 ready 時不送出任何業務查詢（TASK-FE-A1）；帳戶切換時舊資料不會出現（TASK-FE-A2）。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowDownToLine } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import ActivityTimeline from '@/js/components/dashboard/ActivityTimeline'
import BalanceOverview from '@/js/components/dashboard/BalanceOverview'
import CredentialList from '@/js/components/dashboard/CredentialList'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { explorerUrl } from '@/libs/chains'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useUserBalance, useUserMacaroonCount, useUserMacaroons, useUserTransactions } from '@/libs/hooks/useGatewayQueries'
import { useNowSec } from '@/libs/hooks/useNow'
import { useViewedAccount } from '@/libs/hooks/useViewedAccount'

const CREDENTIAL_PAGE_SIZE = 10
const ACTIVITY_PAGE_SIZE = 8

export default function DashboardView() {
  const envResult = useEnvironment()
  const env = envResult.environment
  const scope = env.status === 'ready' ? env.scope : null
  const account = useViewedAccount()
  const address = account.address
  const nowSec = useNowSec()

  const [filter, setFilter] = useState('')
  const [credentialPage, setCredentialPage] = useState(1)
  const [activityPage, setActivityPage] = useState(1)

  // 換帳戶或換篩選條件時回到第一頁
  useEffect(() => {
    setCredentialPage(1)
    setActivityPage(1)
  }, [address])
  useEffect(() => setCredentialPage(1), [filter])

  const balance = useUserBalance(scope, address)
  const credentialTotal = useUserMacaroonCount(scope, address)
  const credentials = useUserMacaroons(scope, address, credentialPage, CREDENTIAL_PAGE_SIZE, filter)
  const activity = useUserTransactions(scope, address, activityPage, ACTIVITY_PAGE_SIZE)

  const waiting = env.status === 'loading' || (account.mode === 'none' && account.wallet.status === 'loading')
  const params = {
    reportGrace: env.status === 'ready' ? env.meta.params.reportGrace ?? null : null,
    settlementGrace: env.status === 'ready' ? env.meta.params.settlementGrace ?? null : null,
  }
  const explorer = env.status === 'ready' ? explorerUrl(env.meta.chainId) : null
  const idleMessage = env.status === 'ready' ? '連接錢包，或唯讀檢視一個地址' : '等待 Gateway 的網路與部署資訊'

  return (
    <>
      <PageHeader
        eyebrow="帳戶"
        title="總覽"
        description="Vault 中的 USDC、你簽出的支付憑證，以及已上鏈的活動。"
        actions={
          <Link href="/deposit" className="btn-primary">
            <ArrowDownToLine size={16} aria-hidden />
            入金
          </Link>
        }
      />

      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={envResult} />
        </div>
        <AccountBar account={account} />

        <BalanceOverview balance={balance} credentialTotal={credentialTotal} waiting={waiting} />

        <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
          <div className="xl:col-span-2">
            <CredentialList
              role="user"
              query={credentials}
              page={credentialPage}
              onPageChange={setCredentialPage}
              filter={filter}
              onFilterChange={setFilter}
              nowSec={nowSec}
              params={params}
              explorer={explorer}
              idleMessage={idleMessage}
              waiting={waiting}
            />
          </div>
          <ActivityTimeline
            query={activity}
            address={address}
            page={activityPage}
            onPageChange={setActivityPage}
            nowSec={nowSec}
            explorer={explorer}
            idleMessage={idleMessage}
            waiting={waiting}
          />
        </div>

        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
