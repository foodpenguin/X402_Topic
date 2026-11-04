'use client'
import { t } from '@/libs/i18n'

/**
 * 需要錢包簽名的操作是否可以進行，以及不能進行時要告訴使用者什麼。
 * 唯讀檢視、未連線、合約錢包、部署資訊尚未就緒、部署不符時一律不能送出；網路不對時允許（送出時才請錢包切換，
 * 並在切換後確認是 EOA 才簽名）。錢包已在正確的鏈上但帳戶型別還沒確認（unknown）時不放行（FP-10）。
 *
 * `feature`：不需要 Gateway 的鏈上操作（Exit、續送出金憑證、爭議）在 Gateway 停機且有釘選位址時仍可進行；
 * 預設 'gateway'，Gateway 停機時顯示停機。
 */
import type { ReactNode } from 'react'
import { CloudOff, Eye, ShieldAlert, Wallet } from 'lucide-react'
import { chainDisplayName } from '@/libs/chains'
import { featureAccess, type EnvironmentState, type Feature } from '@/libs/environment'
import type { ViewedAccount } from '@/libs/hooks/useViewedAccount'
import { walletText } from '@/lang/app'

export interface GateResult {
  ok: boolean
  /** ok=false 時顯示在表單上方的說明與操作；ok=true 時可能是提示（例如會切換網路）或 null */
  notice: ReactNode
}

function Box({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-3 rounded-lg border border-line bg-surface-subtle px-4 py-3 text-sm">
      <span className="mt-0.5 text-text-muted">{icon}</span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="font-medium text-ink">{title}</p>
        {children && <div className="text-text-secondary">{children}</div>}
      </div>
      {action}
    </div>
  )
}

export function useActionGate(env: EnvironmentState, account: ViewedAccount, feature: Feature = 'gateway'): GateResult {
  const wallet = account.wallet
  const access = featureAccess(env, feature)
  if (!access.ok) {
    if (access.reason === 'gateway-down') {
      return { ok: false, notice: <Box icon={<CloudOff size={16} />} title={t("Gateway 停機中")}>{access.message}</Box> }
    }
    if (access.reason === 'deployment-mismatch') {
      return { ok: false, notice: <Box icon={<ShieldAlert size={16} />} title={t("部署不符，已停止寫入操作")}>{access.message}</Box> }
    }
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title={access.message} /> }
  }
  const chainId = access.deployment.chainId
  if (account.mode === 'watch') {
    return {
      ok: false,
      notice: (
        <Box
          icon={<Eye size={16} />}
          title={t("唯讀檢視中，不能簽名")}
          action={
            <button type="button" className="btn-secondary btn-sm" onClick={() => account.setWatch(null)}>
              {t("結束唯讀檢視")}</button>
          }
        >
        </Box>
      ),
    }
  }
  if (wallet.status === 'loading') {
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title={t("正在確認錢包狀態")} /> }
  }
  if (wallet.status === 'unavailable') {
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title={walletText.unavailable}>{wallet.unavailableReason}</Box> }
  }
  if (wallet.status !== 'connected' || !wallet.address) {
    return {
      ok: false,
      notice: (
        <Box
          icon={<Wallet size={16} />}
          title={t("需要連接錢包")}
          action={
            <button
              type="button"
              className="btn-primary btn-sm"
              onClick={() => (wallet.status === 'no-wallet' ? wallet.connectWallet() : wallet.login())}
              disabled={wallet.isLoginPending}
            >
              {wallet.isLoginPending ? walletText.connecting : walletText.connect}
            </button>
          }
        >
        </Box>
      ),
    }
  }
  if (wallet.accountKind === 'contract') {
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title={t("不支援合約錢包")}>{walletText.contractWallet}</Box> }
  }
  if (wallet.chainId !== chainId) {
    return {
      ok: true,
      notice: (
        <p className="text-xs text-text-muted">
          {t("錢包目前在 {0}；送出時會請錢包切換到 {1}，並確認是 EOA 後才簽名。", chainDisplayName(wallet.chainId), chainDisplayName(chainId))}
        </p>
      ),
    }
  }
  if (wallet.accountKind !== 'eoa' && !wallet.isEmbedded) {
    return {
      ok: false,
      notice: (
        <Box
          icon={<Wallet size={16} />}
          title={t("正在確認錢包型別")}
          action={
            <button type="button" className="btn-secondary btn-sm" onClick={wallet.recheckAccountKind}>
              {t("重新確認")}</button>
          }
        >
          {t("本階段只支援 EOA；確認不是合約錢包之後才能簽名。若一直停在這裡，請按「重新確認」，或檢查錢包的網路連線。")}</Box>
      ),
    }
  }
  return { ok: true, notice: null }
}
