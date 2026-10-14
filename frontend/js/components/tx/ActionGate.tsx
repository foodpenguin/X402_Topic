'use client'

/**
 * 需要錢包簽名的操作是否可以進行，以及不能進行時要告訴使用者什麼。
 * 唯讀檢視、未連線、合約錢包、部署資訊尚未就緒時一律不能送出；網路不對時允許（送出時才請錢包切換）。
 */
import type { ReactNode } from 'react'
import { Eye, Wallet } from 'lucide-react'
import { chainDisplayName } from '@/libs/chains'
import type { EnvironmentState } from '@/libs/environment'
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

export function useActionGate(env: EnvironmentState, account: ViewedAccount): GateResult {
  const wallet = account.wallet
  if (env.status !== 'ready') {
    return {
      ok: false,
      notice: <Box icon={<Wallet size={16} />} title="等待 Gateway 的網路與部署資訊">取得部署資訊並核對網路後才能進行資金操作。</Box>,
    }
  }
  if (account.mode === 'watch') {
    return {
      ok: false,
      notice: (
        <Box
          icon={<Eye size={16} />}
          title="唯讀檢視中，不能簽名"
          action={
            <button type="button" className="btn-secondary btn-sm" onClick={() => account.setWatch(null)}>
              結束唯讀檢視
            </button>
          }
        >
          這個頁面目前顯示的是其他地址的公開資料。要進行操作，請結束唯讀檢視並使用自己的錢包。
        </Box>
      ),
    }
  }
  if (wallet.status === 'loading') {
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title="正在確認錢包狀態" /> }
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
          title="需要連接錢包"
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
          這個操作需要由你的錢包簽名。簽名只授權畫面上列出的內容。
        </Box>
      ),
    }
  }
  if (wallet.accountKind === 'contract') {
    return { ok: false, notice: <Box icon={<Wallet size={16} />} title="不支援合約錢包">{walletText.contractWallet}</Box> }
  }
  if (!wallet.isCorrectChain && env.meta.chainId) {
    return {
      ok: true,
      notice: (
        <p className="text-xs text-text-muted">
          錢包目前在 {chainDisplayName(wallet.chainId)}；送出時會請錢包切換到 {chainDisplayName(env.meta.chainId)}。
        </p>
      ),
    }
  }
  return { ok: true, notice: null }
}
