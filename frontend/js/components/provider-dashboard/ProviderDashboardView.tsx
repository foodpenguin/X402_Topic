'use client'
import { t } from '@/libs/i18n'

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
        title={t("收益總覽")}
        help="/docs/whitepaper#provider"
        actions={
          !watch && (
            <>
              <Link href="/provider-dashboard/evidence" className="btn-secondary">
                <Archive size={16} aria-hidden />
                {t("備份證據")}</Link>
              <Link href="/withdraw?role=provider" className="btn-primary">
                <ArrowUpFromLine size={16} aria-hidden />
                {t("提領收益")}</Link>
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
            <EmptyState icon={<Server size={18} />} title={t("此地址尚未註冊為供應商")}>
              {t("質押註冊後即可上架。")}</EmptyState>
            {!watch && (
              <div className="flex justify-center border-t-2 border-dashed border-line px-5 py-4">
                <Link href="/provider-dashboard/settings" className="btn-primary btn-sm">
                  <BadgeCheck size={14} aria-hidden />
                  {t("質押並註冊")}</Link>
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
              {cooldown.getTime() > Date.now()
                ? t("解質押冷卻中，至 {0}。期間不接受新憑證。", formatDateTime(cooldown))
                : t("解質押冷卻期已於 {0} 結束。", formatDateTime(cooldown))}
            </p>
          </Notice>
        )}

        {!notRegistered && (
          <section className="card" aria-labelledby="earnings-title">
            <div className="card-header flex-wrap">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 id="earnings-title" className="card-title">
                  {t("收益與餘額")}</h2>
                {p && (
                  <span className="text-xs text-text-muted">
                    {hostnameFromEndpoint(p.endpointUrl) ?? t("端點格式無效")}  {t("· 質押")} {formatUsdc(p.stakeAmount) ?? '—'} USDC
                  </span>
                )}
                {p && !p.isActive && <StatusBadge tone="neutral">{t("未接受新憑證")}</StatusBadge>}
              </div>
              {data?.asOf?.appliedBlock !== undefined && data?.asOf?.appliedBlock !== null && (
                <span className="text-xs text-text-muted">{t("反映至區塊")} {formatBlock(data.asOf.appliedBlock)}</span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-4 px-5 py-5 sm:grid-cols-2 xl:grid-cols-4">
                <Stat
                  tone="dark"
                  brackets
                  code="WITHDRAWABLE"
                  label={hasWithdrawable || !data ? t("可提領") : t("Vault 鏈上餘額")}
                  value={
                    data
                      ? hasWithdrawable
                        ? formatUsdc(data.withdrawableBalance) ?? t("暫時無法取得")
                        : formatUsdc(data.onChainBalance) ?? t("暫時無法取得")
                      : null
                  }
                  unit="USDC"
                  emphasis
                  loading={loading && !data}
                />
              <Stat
                tone="panel"
                code="PENDING"
                label={t("待上鏈收益")}
                value={data ? formatUsdc(data.pendingBalance) : null}
                unit="USDC"
                loading={loading && !data}
                hint={
                  data?.nextBatchEta
                    ? t("下一輪結算約 {0}", relativeTime(data.nextBatchEta, nowSec) ?? formatDateTime(dateFromUnixSeconds(data.nextBatchEta)))
                    : t("每小時逐筆上鏈")
                }
              />
              <Stat
                tone="brand"
                code="EARNED"
                label={t("累計收益")}
                value={data ? formatUsdc(data.totalEarned) : null}
                unit="USDC"
                loading={loading && !data}
                hint={t("含待上鏈收益；爭議退款後扣減")}
              />
              <Stat
                tone="panel"
                code="ACTIVE"
                label={t("進行中憑證")}
                value={data ? formatCount(data.activeMacaroons) : null}
                unit={t("張")}
                loading={loading && !data}
              />
            </div>
            {data && isZeroAmount(data.disputeReserved) === false && (
              <div className="border-t-2 border-dashed border-line px-5 py-3 text-xs text-amber-800">
                {t("爭議保留")} {formatUsdc(data.disputeReserved)} USDC
              </div>
            )}
            <div className="px-5 pb-3 empty:hidden">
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
            idleMessage={env.status === 'ready' ? t("連接錢包，或唯讀檢視一個供應商地址") : t("等待 Gateway 的網路與部署資訊")}
            waiting={loading}
            title={t("收到的憑證")}
          />
        )}

        <SyncStatus result={envResult} />
      </div>

      <Drawer
        open={current !== null}
        code="CREDENTIAL"
        title={t("憑證明細")}
        subtitle={current ? t("來自 {0}", shortAddress(current.userAddress)) : undefined}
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
