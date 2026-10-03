'use client'

/**
 * Provider dashboard 的三張卡片（TASK-FE-A6）。卡片的 className 與排版沿用原本的靜態版本。
 *
 *   前提          GET /providers/{addr}：404＋40402 = 未註冊（空狀態，不顯示 0）；cooldownEnd 非 null = 解質押冷卻中
 *   累計收益      GET /provider/{addr}/balance → totalEarned（含待上鏈；小字顯示 pendingBalance）
 *   鏈上可提領    同上 → withdrawableBalance（後端已扣除爭議保留額）。
 *                 後端沒有提供該欄位時，標籤改為「鏈上餘額」並顯示 onChainBalance，不自行推算可提領額。
 *   進行中憑證    同上 → activeMacaroons
 *
 * 未註冊地址的 balance 端點也會回 200 與全 0，所以只有在 profile 確認已註冊後才查 balance，
 * 避免把「未註冊」顯示成「零收益的供應商」。
 */
import { DollarSign, Server, Users } from 'lucide-react'
import { QueryFootnote, StatValue, statFromView } from '@/js/components/status/CardStatus'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import Notice from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import WalletNotice from '@/js/components/status/WalletNotice'
import { providerDashboardText as text } from '@/lang/app'
import { isProviderNotRegistered } from '@/libs/api/errors'
import {
  dateFromUnixSeconds,
  formatCount,
  formatDateTime,
  formatUsdc,
  hostnameFromEndpoint,
  isZeroAmount,
} from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviderBalance, useProviderProfile } from '@/libs/hooks/useGatewayQueries'

export default function ProviderStatCards() {
  const envResult = useEnvironment()
  const wallet = useActiveWallet()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null
  const address = wallet.status === 'connected' ? wallet.address : null

  const profile = useProviderProfile(scope, address)
  const profileView = profile.view
  const notRegistered = profileView.state === 'error' && isProviderNotRegistered(profileView.error)
  const profileFailed = profileView.state === 'error' && !notRegistered
  const registered = profileView.state === 'ready'

  const balance = useProviderBalance(scope, address, registered)
  const balanceView = balance.view
  const balanceData = balanceView.state === 'ready' ? balanceView.data : null

  const waiting =
    envResult.environment.status === 'loading' ||
    (wallet.status === 'loading' && envResult.environment.status === 'ready') ||
    profileView.state === 'loading'

  // 後端有提供 withdrawableBalance（含 null＝未知）才使用「鏈上可提領」；否則退為「鏈上餘額」。
  const hasWithdrawable = balanceData !== null && balanceData.withdrawableBalance !== undefined
  const fundsLabel = balanceData !== null && !hasWithdrawable ? text.onChainBalance : text.withdrawable

  const pendingText = balanceData ? formatUsdc(balanceData.pendingBalance) : null
  const onChainText = balanceData ? formatUsdc(balanceData.onChainBalance) : null
  const reservedText =
    balanceData && isZeroAmount(balanceData.disputeReserved) === false ? formatUsdc(balanceData.disputeReserved) : null

  const profileData = profileView.state === 'ready' ? profileView.data : null
  const stakeText = profileData ? formatUsdc(profileData.stakeAmount) : null
  const host = profileData ? hostnameFromEndpoint(profileData.endpointUrl) : null
  const cooldownDate = profileData ? dateFromUnixSeconds(profileData.cooldownEnd) : null
  const cooldownText = formatDateTime(cooldownDate)

  return (
    <>
      <div className="max-w-5xl mx-auto mb-6 space-y-3 empty:hidden">
        <EnvironmentNotice result={envResult} />
        <WalletNotice wallet={wallet} />
        {notRegistered && (
          <Notice tone="info" title={text.notRegistered}>
            <p>{text.notRegisteredDetail}</p>
          </Notice>
        )}
        {profileFailed && (
          <Notice tone="error">
            <QueryFootnote view={profileView} retry={profile.retry} />
          </Notice>
        )}
        {profileData && cooldownDate && cooldownText && (
          <Notice tone="warning">
            {/* 冷卻是否結束以瀏覽器時間粗略判斷，只影響措辭；實際可否提領以鏈上為準。 */}
            <p>{cooldownDate.getTime() > Date.now() ? text.cooldown(cooldownText) : text.cooldownEnded(cooldownText)}</p>
          </Notice>
        )}
        {profileView.state === 'ready' && profileView.stale && (
          <Notice tone="warning">
            <QueryFootnote view={profileView} retry={profile.retry} />
          </Notice>
        )}
      </div>

      <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="stat-glow-card p-8 glass-card-hover">
          <DollarSign size={22} className="text-prism-purple mb-4" />
          <p className="text-micro text-text-muted mb-2">{text.totalEarned}</p>
          <StatValue
            display={statFromView(balanceView, (data) => formatUsdc(data.totalEarned), waiting)}
            className="stat-number text-3xl text-text-primary"
          />
          <p className="text-sm text-text-secondary mt-1">{text.unitUsdc}</p>
          {pendingText !== null && <p className="text-xs text-text-muted mt-2">{text.pending(pendingText)}</p>}
          <QueryFootnote view={balanceView} retry={balance.retry} />
        </div>

        <div className="stat-glow-card p-8 glass-card-hover">
          <Server size={22} className="text-prism-purple mb-4" />
          <p className="text-micro text-text-muted mb-2">{fundsLabel}</p>
          <StatValue
            display={statFromView(
              balanceView,
              (data) =>
                data.withdrawableBalance !== undefined
                  ? formatUsdc(data.withdrawableBalance)
                  : formatUsdc(data.onChainBalance),
              waiting
            )}
            className="stat-number text-3xl text-text-primary"
          />
          <p className="text-sm text-text-secondary mt-1">{text.unitUsdc}</p>
          {balanceData && hasWithdrawable && (
            <p className="text-xs text-text-muted mt-2">
              {onChainText !== null ? text.onChain(onChainText) : text.onChainUnknown}
              {reservedText !== null ? ` ／ ${text.reserved(reservedText)}` : ''}
            </p>
          )}
          <QueryFootnote view={balanceView} retry={balance.retry} />
        </div>

        <div className="stat-glow-card p-8 glass-card-hover">
          <Users size={22} className="text-prism-purple mb-4" />
          <p className="text-micro text-text-muted mb-2">{text.credentialActive}</p>
          <StatValue
            display={statFromView(balanceView, (data) => formatCount(data.activeMacaroons), waiting)}
            className="stat-number text-3xl text-text-primary"
          />
          <p className="text-sm text-text-secondary mt-1">{text.unitCredential}</p>
          <QueryFootnote view={balanceView} retry={balance.retry} />
        </div>
      </div>

      <div className="max-w-5xl mx-auto">
        {profileData && stakeText !== null && (
          <p className="mt-6 text-sm text-text-secondary">
            {text.registered(stakeText)}
            {host ? ` · ${host}` : ''}
            {!profileData.isActive ? ` · ${text.notAccepting}` : ''}
          </p>
        )}
        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
