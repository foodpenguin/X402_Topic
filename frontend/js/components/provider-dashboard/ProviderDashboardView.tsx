'use client'

/**
 * 供應商後台（TASK-FE-A6）：收益與可提領額（指標摘要）＋ 收到的憑證（資料表＋明細抽屜）。
 *
 *   前提          GET /providers/{addr}：404＋40402＝未註冊（空狀態，不顯示 0）
 *   收益與餘額    GET /provider/{addr}/balance
 *   收到的憑證    GET /provider/{addr}/macaroons
 *
 * 未註冊地址的 balance 端點也會回 200 與全 0，所以只有確認已註冊後才查 balance 與憑證，
 * 避免把「未註冊」顯示成「零收益的供應商」。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Archive, ArrowUpFromLine, BadgeCheck, Server } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import CredentialDetail from '@/js/components/credentials/CredentialDetail'
import CredentialTable from '@/js/components/credentials/CredentialTable'
import Drawer from '@/js/components/ui/Drawer'
import type { Ticket } from '@/libs/api/types'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import Notice from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { EmptyState, Stat, StatusBadge } from '@/js/components/ui/primitives'
import { isProviderNotRegistered } from '@/libs/api/errors'
import { explorerUrl } from '@/libs/chains'
import { relativeTime } from '@/libs/credentials'
import {
  dateFromUnixSeconds,
  formatBlock,
  formatCount,
  formatDateTime,
  formatUsdc,
  hostnameFromEndpoint,
  isZeroAmount,
  shortAddress,
} from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviderBalance, useProviderMacaroons, useProviderProfile } from '@/libs/hooks/useGatewayQueries'
import { useNowSec } from '@/libs/hooks/useNow'
import { useViewedAccount } from '@/libs/hooks/useViewedAccount'

const PAGE_SIZE = 10

export default function ProviderDashboardView() {
  const envResult = useEnvironment()
  const env = envResult.environment
  const scope = env.status === 'ready' ? env.scope : null
  const account = useViewedAccount()
  const address = account.address
  const nowSec = useNowSec()
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Ticket | null>(null)
  useEffect(() => {
    setPage(1)
    setSelected(null)
  }, [address])

  const profile = useProviderProfile(scope, address)
  const profileView = profile.view
  const notRegistered = profileView.state === 'error' && isProviderNotRegistered(profileView.error)
  const registered = profileView.state === 'ready'
  const balance = useProviderBalance(scope, address, registered)
  const credentials = useProviderMacaroons(scope, address, page, PAGE_SIZE, registered)

  const data = balance.view.state === 'ready' ? balance.view.data : null
  const p = profileView.state === 'ready' ? profileView.data : null
  const loading =
    env.status === 'loading' ||
    profileView.state === 'loading' ||
    balance.view.state === 'loading' ||
    (account.mode === 'none' && account.wallet.status === 'loading')
  const cooldown = p ? dateFromUnixSeconds(p.cooldownEnd) : null
  const params = {
    reportGrace: env.status === 'ready' ? env.meta.params.reportGrace ?? null : null,
    settlementGrace: env.status === 'ready' ? env.meta.params.settlementGrace ?? null : null,
  }
  const hasWithdrawable = data !== null && data.withdrawableBalance !== undefined
  const watch = account.mode === 'watch'
  const list = credentials.view.state === 'ready' ? credentials.view.data.data : null
  const current = selected && list ? list.find((t) => t.macaroonId === selected.macaroonId) ?? selected : selected

  return (
    <>
      <PageHeader
        eyebrow="供應商"
        title="收益總覽"
        description="收益、可提領金額，以及使用者付給你的憑證。"
        actions={
          !watch && (
            <>
              <Link href="/provider-dashboard/evidence" className="btn-secondary">
                <Archive size={16} aria-hidden />
                備份證據
              </Link>
              <Link href="/withdraw?role=provider" className="btn-primary">
                <ArrowUpFromLine size={16} aria-hidden />
                提領收益
              </Link>
            </>
          )
        }
      />

      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={envResult} />
        </div>
        <AccountBar account={account} />

        {notRegistered && (
          <div className="card">
            <EmptyState icon={<Server size={18} />} title="此地址尚未註冊為供應商">
              供應商在鏈上對 Registry 質押 USDC 並呼叫 registerProvider 即可上架，不需人工審核。
              註冊後，收益與收到的憑證會顯示在這裡。
            </EmptyState>
            {!watch && (
              <div className="flex justify-center border-t border-line px-5 py-4">
                <Link href="/provider-dashboard/settings" className="btn-primary btn-sm">
                  <BadgeCheck size={14} aria-hidden />
                  質押並註冊
                </Link>
              </div>
            )}
          </div>
        )}

        {profileView.state === 'error' && !notRegistered && (
          <Notice tone="error">
            <QueryFootnote view={profileView} retry={profile.retry} />
          </Notice>
        )}

        {cooldown && (
          <Notice tone="warning">
            <p>
              {cooldown.getTime() > Date.now() ? '解質押冷卻中，至 ' : '解質押冷卻期已於 '}
              {formatDateTime(cooldown)}
              {cooldown.getTime() > Date.now() ? '。期間不接受新憑證。' : ' 結束。'}
            </p>
          </Notice>
        )}

        {!notRegistered && (
          <section className="card" aria-labelledby="earnings-title">
            <div className="card-header flex-wrap">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 id="earnings-title" className="card-title">
                  收益與餘額
                </h2>
                {p && (
                  <span className="text-xs text-text-muted">
                    {hostnameFromEndpoint(p.endpointUrl) ?? '端點格式無效'} · 質押 {formatUsdc(p.stakeAmount) ?? '—'} USDC
                  </span>
                )}
                {p && !p.isActive && <StatusBadge tone="neutral">未接受新憑證</StatusBadge>}
              </div>
              {data?.asOf?.appliedBlock !== undefined && data?.asOf?.appliedBlock !== null && (
                <span className="text-xs text-text-muted">反映至區塊 {formatBlock(data.asOf.appliedBlock)}</span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-6 px-5 py-5 lg:grid-cols-4">
              <div className="col-span-2 lg:col-span-1">
                <Stat
                  label={hasWithdrawable || !data ? '可提領' : 'Vault 鏈上餘額'}
                  value={
                    data
                      ? hasWithdrawable
                        ? formatUsdc(data.withdrawableBalance) ?? '暫時無法取得'
                        : formatUsdc(data.onChainBalance) ?? '暫時無法取得'
                      : null
                  }
                  unit="USDC"
                  emphasis
                  loading={loading && !data}
                  hint="已上鏈入帳、扣除爭議保留後的金額"
                />
              </div>
              <Stat
                label="待上鏈收益"
                value={data ? formatUsdc(data.pendingBalance) : null}
                unit="USDC"
                loading={loading && !data}
                hint={
                  data?.nextBatchEta
                    ? `下一輪結算約 ${relativeTime(data.nextBatchEta, nowSec) ?? formatDateTime(dateFromUnixSeconds(data.nextBatchEta))}`
                    : '每小時逐筆上鏈'
                }
              />
              <Stat
                label="累計收益"
                value={data ? formatUsdc(data.totalEarned) : null}
                unit="USDC"
                loading={loading && !data}
                hint="含待上鏈；爭議退款後扣減"
              />
              <Stat
                label="進行中憑證"
                value={data ? formatCount(data.activeMacaroons) : null}
                unit="張"
                loading={loading && !data}
                hint="尚未回報用量的憑證"
              />
            </div>
            {data && isZeroAmount(data.disputeReserved) === false && (
              <div className="border-t border-line px-5 py-3 text-xs text-amber-800">
                爭議保留 {formatUsdc(data.disputeReserved)} USDC：只保留被爭議的金額，其餘仍可提領。
              </div>
            )}
            <div className="border-t border-line bg-surface-subtle px-5 py-3 text-xs text-text-muted">
              回報用量後先記為待上鏈收益；Gateway 每小時逐筆上鏈後才計入可提領。Gateway 停止服務時，
              可在憑證到期後 4 小時內以自己保存的證據直接上鏈結算。
              <QueryFootnote view={balance.view} retry={balance.retry} />
            </div>
          </section>
        )}

        {!notRegistered && (
          <CredentialTable
            role="provider"
            query={credentials}
            onPageChange={setPage}
            nowSec={nowSec}
            selectedId={current?.macaroonId ?? null}
            onSelect={setSelected}
            idleMessage={env.status === 'ready' ? '連接錢包，或唯讀檢視一個供應商地址' : '等待 Gateway 的網路與部署資訊'}
            waiting={loading}
            title="收到的憑證"
            description="使用者付給你的憑證；結算後每小時逐筆上鏈。點選查看結算期限與證據。"
          />
        )}

        <SyncStatus result={envResult} />
      </div>

      <Drawer
        open={current !== null}
        title="憑證明細"
        subtitle={current ? `來自 ${shortAddress(current.userAddress)}` : undefined}
        onClose={() => setSelected(null)}
      >
        {current && (
          <CredentialDetail
            ticket={current}
            role="provider"
            nowSec={nowSec}
            params={params}
            explorer={env.status === 'ready' ? explorerUrl(env.meta.chainId) : null}
            env={env}
            canSign={account.mode === 'wallet'}
          />
        )}
      </Drawer>
    </>
  )
}
