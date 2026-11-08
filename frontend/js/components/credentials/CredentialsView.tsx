'use client'
import { t } from '@/libs/i18n'

/**
 * 支付憑證（P02 資料表＋右側明細抽屜）。
 * 「我付出的」＝此地址以使用者身分簽出的憑證；「我收到的」＝此地址以供應商身分收到的憑證。
 * 帳戶在鏈上與鏈下都是同一個餘額（規格 §7），兩種身分只是看同一個地址的不同方向。
 */
import { useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import AccountBar from '@/js/components/account/AccountBar'
import CredentialDetail from '@/js/components/credentials/CredentialDetail'
import CredentialTable from '@/js/components/credentials/CredentialTable'
import type { CredentialRole } from '@/js/components/credentials/shared'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import Drawer from '@/js/components/ui/Drawer'
import type { Ticket } from '@/libs/api/types'
import { useConsole } from '@/libs/hooks/useConsole'
import { useProviderMacaroons, useUserMacaroons } from '@/libs/hooks/useGatewayQueries'
import { shortAddress } from '@/libs/format'

const PAGE_SIZE = 20

export default function CredentialsView() {
  const c = useConsole()
  const params = useSearchParams()
  const [role, setRole] = useState<CredentialRole>(params?.get('role') === 'provider' ? 'provider' : 'user')
  const [filter, setFilter] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Ticket | null>(null)

  useEffect(() => {
    setPage(1)
    setSelected(null)
  }, [c.address, role, filter])

  const userQuery = useUserMacaroons(role === 'user' ? c.scope : null, c.address, page, PAGE_SIZE, filter)
  const providerQuery = useProviderMacaroons(c.scope, c.address, page, PAGE_SIZE, role === 'provider')
  const query = role === 'user' ? userQuery : providerQuery

  // 輪詢更新後，抽屜內顯示最新的那一筆
  const list = query.view.state === 'ready' ? query.view.data.data : null
  const current = selected && list ? list.find((t) => t.macaroonId === selected.macaroonId) ?? selected : selected

  return (
    <>
      <PageHeader
        title={t("支付憑證")}
        help="/docs/whitepaper#timeline"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        <div className="flex flex-wrap items-center gap-3">
          <div className="segmented" role="group" aria-label={t("憑證方向")}>
            <button type="button" aria-pressed={role === 'user'} onClick={() => setRole('user')}>
              {t("我付出的")}</button>
            <button type="button" aria-pressed={role === 'provider'} onClick={() => setRole('provider')}>
              {t("我收到的（供應商）")}</button>
          </div>
          {role === 'provider' && <p className="text-xs text-text-muted">{t("供應商收到的憑證不提供狀態篩選（Gateway 端點未支援）。")}</p>}
        </div>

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
          />
        )}
      </Drawer>
    </>
  )
}
