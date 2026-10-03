'use client'

/**
 * 使用者 dashboard 的三張卡片（TASK-FE-A4）。卡片的 className 與排版沿用原本的靜態版本，
 * 只把寫死的數字換成 Gateway 的真實資料，並補上必要的狀態小字。
 *
 *   可用餘額     GET /user/{addr}/balance → availableBalance（小字：lockedBalance、onChainBalance）
 *   憑證總數     GET /user/{addr}/macaroons?page=1&pageSize=1 → pagination.totalItems
 *   進行中憑證   GET /user/{addr}/balance → activeMacaroons
 *
 * 任何失敗都不會退回靜態數字：沒有資料時數字位置顯示「—」。
 */
import { BarChart2, CreditCard, Key } from 'lucide-react'
import { QueryFootnote, StatValue, statFromView } from '@/js/components/status/CardStatus'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import SyncStatus from '@/js/components/status/SyncStatus'
import WalletNotice from '@/js/components/status/WalletNotice'
import { userDashboardText as text } from '@/lang/app'
import { formatBlock, formatCount, formatUsdc, isZeroAmount } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useUserBalance, useUserMacaroonCount } from '@/libs/hooks/useGatewayQueries'

export default function UserStatCards() {
  const envResult = useEnvironment()
  const wallet = useActiveWallet()
  const scope = envResult.environment.status === 'ready' ? envResult.environment.scope : null
  const address = wallet.status === 'connected' ? wallet.address : null

  // 登入服務或 meta 還在初始化：還不知道要不要查、查誰，卡片先顯示載入中。
  const waiting =
    envResult.environment.status === 'loading' ||
    (wallet.status === 'loading' && envResult.environment.status === 'ready')

  const balance = useUserBalance(scope, address)
  const macaroons = useUserMacaroonCount(scope, address)

  const balanceData = balance.view.state === 'ready' ? balance.view.data : null
  const lockedText = balanceData ? formatUsdc(balanceData.lockedBalance) : null
  const onChainText = balanceData ? formatUsdc(balanceData.onChainBalance) : null
  const asOfBlock = balanceData ? formatBlock(balanceData.asOf?.appliedBlock) : null

  // 合法的 0：三個數字都確實是 0（不是未知、不是載入失敗）才顯示這行說明。
  // 餘額為 0 不代表從未入金，所以文字只描述現況。
  const allZero =
    balanceData !== null &&
    macaroons.view.state === 'ready' &&
    isZeroAmount(balanceData.availableBalance) === true &&
    isZeroAmount(balanceData.lockedBalance) === true &&
    balanceData.activeMacaroons === 0 &&
    macaroons.view.data === 0

  return (
    <>
      <div className="max-w-5xl mx-auto mb-6 space-y-3 empty:hidden">
        <EnvironmentNotice result={envResult} />
        <WalletNotice wallet={wallet} />
      </div>

      <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="glow-card">
          <div className="glow-card-inner p-8">
            <CreditCard size={22} className="text-prism-purple mb-4" />
            <p className="text-micro text-text-muted mb-2">{text.available}</p>
            <StatValue
              display={statFromView(balance.view, (data) => formatUsdc(data.availableBalance), waiting)}
              className="stat-number text-3xl text-gradient-prism"
            />
            <p className="text-sm text-text-secondary mt-1">{text.unitUsdc}</p>
            {balanceData && (
              <p className="text-xs text-text-muted mt-2">
                {lockedText !== null ? text.locked(lockedText) : null}
                {lockedText !== null ? ' ／ ' : null}
                {onChainText !== null ? text.onChain(onChainText) : text.onChainUnknown}
              </p>
            )}
            {balanceData && asOfBlock && <p className="text-xs text-text-muted mt-1">{text.asOf(asOfBlock)}</p>}
            {balanceData?.deficit === true && <p className="text-xs text-red-700 mt-2">{text.deficit}</p>}
            <QueryFootnote view={balance.view} retry={balance.retry} />
          </div>
        </div>

        <div className="glass-card p-8 glass-card-hover">
          <BarChart2 size={22} className="text-prism-purple mb-4" />
          <p className="text-micro text-text-muted mb-2">{text.credentialTotal}</p>
          <StatValue
            display={statFromView(macaroons.view, (count) => formatCount(count), waiting)}
            className="stat-number text-3xl text-text-primary"
          />
          <p className="text-sm text-text-secondary mt-1">{text.unitCredential}</p>
          <QueryFootnote view={macaroons.view} retry={macaroons.retry} />
        </div>

        <div className="glass-card p-8 glass-card-hover">
          <Key size={22} className="text-prism-purple mb-4" />
          <p className="text-micro text-text-muted mb-2">{text.credentialActive}</p>
          <StatValue
            display={statFromView(balance.view, (data) => formatCount(data.activeMacaroons), waiting)}
            className="stat-number text-3xl text-text-primary"
          />
          <p className="text-sm text-text-secondary mt-1">{text.unitCredential}</p>
          <QueryFootnote view={balance.view} retry={balance.retry} />
        </div>
      </div>

      <div className="max-w-5xl mx-auto">
        {allZero && <p className="mt-6 text-sm text-text-secondary">{text.allZero}</p>}
        <SyncStatus result={envResult} />
      </div>
    </>
  )
}
