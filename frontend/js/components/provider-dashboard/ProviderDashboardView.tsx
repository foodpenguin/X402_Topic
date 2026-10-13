'use client'

/**
 * 供應商後台（TASK-FE-A6）：收益與可提領額（指標摘要）＋ 收到的憑證（摺疊詳情）。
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
import { BookOpen, Server } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import CredentialList from '@/js/components/dashboard/CredentialList'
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
  useEffect(() => setPage(1), [address])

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

  return (
    <>
      <PageHeader
        eyebrow="供應商"
        title="供應商後台"
        description="收益、可提領金額，以及使用者付給你的憑證。"
        actions={
          <Link href="/docs/whitepaper#provider" className="btn-secondary">
            <BookOpen size={16} aria-hidden />
            供應商整合指南
          </Link>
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
          <CredentialList
            role="provider"
            query={credentials}
            page={page}
            onPageChange={setPage}
            nowSec={nowSec}
            params={params}
            explorer={env.status === 'ready' ? explorerUrl(env.meta.chainId) : null}
            idleMessage={env.status === 'ready' ? '連接錢包，或唯讀檢視一個供應商地址' : '等待 Gateway 的網路與部署資訊'}
            waiting={loading}
          />
        )}

        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
