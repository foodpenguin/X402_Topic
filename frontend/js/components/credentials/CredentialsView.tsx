'use client'
import { t } from '@/libs/i18n'

/**
 * 支付憑證（資料表＋右側明細抽屜）。
 * 「我付出的」＝此地址以使用者身分簽出的憑證；「我收到的」＝此地址以供應商身分收到的憑證。
 * 帳戶在鏈上與鏈下都是同一個餘額，兩種身分只是看同一個地址的不同方向。
 *
 * 代理服務有啟用（NEXT_PUBLIC_AGENT_SERVICE_URL）時，另有：
 *   - 憑證明細裡，由 Claude 付款請求產生的憑證會連到該請求並可下載證據；
 *   - 「其他付款請求」分頁：代理服務裡已結束、沒有 Gateway 憑證的請求，也就是 exact（錢包直接付款，不經 Vault），
 *     以及沒有綁定憑證的 settle402（被拒絕、過期或簽發前失敗）。網址 `?role=exact` 仍可用，開啟這個分頁。
 * 兩者都需要登入代理服務；沒有登入時只說明並提供登入入口，不影響憑證本身的瀏覽。
 */
import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import AccountBar from '@/js/components/account/AccountBar'
import CredentialDetail from '@/js/components/credentials/CredentialDetail'
import CredentialTable from '@/js/components/credentials/CredentialTable'
import type { CredentialRole } from '@/js/components/credentials/shared'
import OtherRequests from '@/js/components/credentials/OtherRequests'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import Drawer from '@/js/components/ui/Drawer'
import type { Ticket } from '@/libs/api/types'
import { appConfig } from '@/libs/config'
import { useConsole } from '@/libs/hooks/useConsole'
import { useCredentialAgent, type CredentialAgent } from '@/libs/hooks/useCredentialAgent'
import { useProviderMacaroons, useUserMacaroons } from '@/libs/hooks/useGatewayQueries'
import { shortAddress } from '@/libs/format'

const PAGE_SIZE = 20

type Tab = CredentialRole | 'other'

/** 代理服務是否啟用在建置時就固定，所以這裡的條件不會讓 hook 的呼叫順序改變 */
export default function CredentialsView() {
  return appConfig.agentServiceUrl ? <WithAgent /> : <CredentialsBody agent={null} />
}

function WithAgent() {
  const agent = useCredentialAgent()
  return <CredentialsBody agent={agent} />
}

function CredentialsBody({ agent }: { agent: CredentialAgent | null }) {
  const c = useConsole()
  const params = useSearchParams()
  const initial = params?.get('role')
  const [tab, setTab] = useState<Tab>(initial === 'provider' ? 'provider' : (initial === 'other' || initial === 'exact') && agent ? 'other' : 'user')
  // 憑證表格與明細只有「我付出的」與「我收到的」兩個方向；「其他付款請求」分頁沒有 Gateway 憑證
  const role: CredentialRole = tab === 'provider' ? 'provider' : 'user'
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Ticket | null>(null)

  useEffect(() => {
    setPage(1)
    setSelected(null)
  }, [c.address, tab, filter])

  const userQuery = useUserMacaroons(tab === 'user' ? c.scope : null, c.address, page, PAGE_SIZE, filter)
  const providerQuery = useProviderMacaroons(c.scope, c.address, page, PAGE_SIZE, tab === 'provider')
  const query = role === 'user' ? userQuery : providerQuery

  // 輪詢更新後，抽屜內顯示最新的那一筆
  const list = query.view.state === 'ready' ? query.view.data.data : null
  const current = selected && list ? list.find((t) => t.macaroonId === selected.macaroonId) ?? selected : selected

  return (
    <>
      <PageHeader
        title={t("支付憑證")}
        description={t("你簽出與收到的付款授權。點一筆看明細，也可以從明細對已上鏈的結算提出爭議。")}
        help="/docs/guide#credentials"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        <div className="flex flex-wrap items-center gap-3">
          <div className="segmented" role="group" aria-label={t("憑證方向")}>
            <button type="button" aria-pressed={tab === 'user'} onClick={() => setTab('user')}>
              {t("我付出的")}</button>
            <button type="button" aria-pressed={tab === 'provider'} onClick={() => setTab('provider')}>
              {t("我收到的（供應商）")}</button>
            {agent && (
              <button type="button" aria-pressed={tab === 'other'} onClick={() => setTab('other')}>
                {t("其他付款請求")}</button>
            )}
          </div>
        </div>

        {tab === 'other' && agent ? (
          <OtherRequests agent={agent} explorer={c.explorer} />
        ) : (
          <CredentialTable
            role={role}
            query={query}
            onPageChange={setPage}
            filter={role === 'user' ? filter : undefined}
            onFilterChange={role === 'user' ? setFilter : undefined}
            nowSec={c.nowSec}
            selectedId={current?.macaroonId ?? null}
            onSelect={setSelected}
            idleMessage={c.idleMessage}
            waiting={c.waiting}
            title={role === 'user' ? t("我付出的憑證") : t("我收到的憑證")}
          />
        )}
        <SyncStatus result={c.envResult} />
      </div>

      <Drawer
        open={current !== null}
        code="CREDENTIAL"
        title={t("憑證明細")}
        subtitle={current ? `${role === 'user' ? t("付給") : t("來自")} ${shortAddress(role === 'user' ? current.providerAddress : current.userAddress)}` : undefined}
        onClose={() => setSelected(null)}
      >
        {current && (
          <CredentialDetail
            ticket={current}
            role={role}
            nowSec={c.nowSec}
            params={c.params}
            explorer={c.explorer}
            env={c.env}
            canSign={c.canSign}
            agent={agent}
          />
        )}
      </Drawer>
    </>
  )
}
