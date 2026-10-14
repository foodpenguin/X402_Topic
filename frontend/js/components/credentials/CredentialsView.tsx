'use client'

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
        eyebrow="帳戶"
        title="支付憑證"
        description="每張憑證是一筆有上限、有期限的付款授權。點選任一列查看時間線、上鏈結算與爭議。"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        <div className="flex flex-wrap items-center gap-3">
          <div className="segmented" role="group" aria-label="憑證方向">
            <button type="button" aria-pressed={role === 'user'} onClick={() => setRole('user')}>
              我付出的
            </button>
            <button type="button" aria-pressed={role === 'provider'} onClick={() => setRole('provider')}>
              我收到的（供應商）
            </button>
          </div>
          {role === 'provider' && <p className="text-xs text-text-muted">供應商收到的憑證不提供狀態篩選（Gateway 端點未支援）。</p>}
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
          title={role === 'user' ? '我付出的憑證' : '我收到的憑證'}
          description={role === 'user' ? '依建立時間由新到舊；排序只作用於目前這一頁。' : '使用者付給此地址的憑證；結算後每小時逐筆上鏈。'}
        />
      </div>

      <Drawer
        open={current !== null}
        title="憑證明細"
        subtitle={current ? `${role === 'user' ? '付給' : '來自'} ${shortAddress(role === 'user' ? current.providerAddress : current.userAddress)}` : undefined}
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
