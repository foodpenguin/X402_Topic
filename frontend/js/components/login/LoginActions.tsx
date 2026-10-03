'use client'

/**
 * 登入頁的兩個既有按鈕（TASK-FE-A2）。className 沿用原本的靜態版本。
 *
 * - 「連接 Web3 錢包」→ Privy 登入視窗（只顯示錢包）
 * - 「Email 登入」→ Privy 登入視窗（只顯示 Email）；Privy 會為沒有錢包的使用者建立嵌入式錢包
 * - 登入成功、或已登入者進入此頁 → 導向 /dashboard
 * - 使用者關閉 Privy 視窗 → 留在原頁，不顯示錯誤（取消不是錯誤）
 *
 * 登入只代表取得一個錢包地址；Gateway 不讀取 Privy 的登入狀態。
 */
import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { Mail, Wallet } from 'lucide-react'
import { loginText, walletText } from '@/lang/app'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'

export default function LoginActions() {
  const wallet = useActiveWallet()
  const router = useRouter()

  const connected = wallet.status === 'connected'
  useEffect(() => {
    if (connected) router.replace('/dashboard')
  }, [connected, router])

  const disabled =
    wallet.status === 'unavailable' || wallet.status === 'loading' || wallet.isLoginPending || connected

  let hint: string | null = null
  if (wallet.status === 'unavailable') hint = wallet.unavailableReason
  else if (connected) hint = loginText.redirecting
  else if (wallet.status === 'no-wallet') hint = walletText.needsWallet
  else if (wallet.isLoginPending) hint = loginText.pending

  return (
    <>
      <button
        type="button"
        className="btn-primary w-full py-4 mb-3 flex items-center justify-center gap-2 disabled:opacity-60"
        onClick={() => wallet.login('wallet')}
        disabled={disabled}
      >
        <Wallet size={20} />
        {loginText.walletButton}
      </button>
      <button
        type="button"
        className="btn-outline w-full py-4 mb-6 flex items-center justify-center gap-2 disabled:opacity-60"
        onClick={() => wallet.login('email')}
        disabled={disabled || wallet.status === 'no-wallet'}
      >
        <Mail size={20} />
        {loginText.emailButton}
      </button>
      {hint && (
        <p className="text-xs text-text-secondary text-center mb-3" role="status">
          {hint}
        </p>
      )}
      {wallet.loginError && (
        <p className="text-xs text-red-700 text-center mb-3" role="alert">
          {wallet.loginError}
        </p>
      )}
      <p className="text-xs text-text-muted text-center mb-3">{walletText.eoaOnlyNote}</p>
    </>
  )
}
