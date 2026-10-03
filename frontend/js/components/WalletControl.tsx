'use client'

/**
 * 導覽列的錢包按鈕（TASK-FE-A2）。沿用原本「連接錢包」按鈕的 className；
 * 連線後同一顆按鈕改顯示縮寫地址與網路，點擊展開：複製地址、切換網路、選擇錢包、中斷連線。
 *
 * 為何需要這些最小調整：使用者必須知道目前以哪個地址、哪條鏈檢視資料，否則無法判斷數字屬於誰；
 * 中斷連線則是切換帳戶與清除資料的必要入口。
 */
import { useEffect, useRef, useState } from 'react'
import { walletText } from '@/lang/app'
import { chainDisplayName } from '@/libs/chains'
import { shortAddress } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'

type Variant = 'desktop' | 'mobile'

const buttonClass: Record<Variant, string> = {
  desktop: 'btn-primary px-5 py-2.5 text-sm flex items-center gap-2',
  mobile: 'btn-primary px-4 py-3 text-sm w-full',
}

const menuItemClass =
  'w-full text-left px-3 py-2 rounded-lg text-sm text-text-secondary hover:text-text-primary hover:bg-bg-soft disabled:opacity-50'

export default function WalletControl({ variant }: { variant: Variant }) {
  const wallet = useActiveWallet()
  const [open, setOpen] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const rootRef = useRef<HTMLDivElement>(null)

  const hasMenu = wallet.status === 'connected' || wallet.status === 'no-wallet'

  // 狀態離開「可展開」時收起選單（例如中斷連線後）。
  useEffect(() => {
    if (!hasMenu) setOpen(false)
  }, [hasMenu])

  // 點擊外部或按 Esc 收起。
  useEffect(() => {
    if (!open) return
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (copyState === 'idle') return
    const timer = setTimeout(() => setCopyState('idle'), 2000)
    return () => clearTimeout(timer)
  }, [copyState])

  const dot = variant === 'desktop' ? <span className="pulse-dot" style={{ width: 6, height: 6 }} /> : null

  // ── 未連線的各種狀態：維持原本的「連接錢包」按鈕 ──────────────────────────
  if (wallet.status === 'unavailable') {
    return (
      <button
        type="button"
        className={`${buttonClass[variant]} opacity-60 cursor-not-allowed`}
        disabled
        title={wallet.unavailableReason ?? walletText.unavailable}
      >
        {dot}
        {walletText.connect}
      </button>
    )
  }

  if (wallet.status === 'loading') {
    return (
      <button type="button" className={buttonClass[variant]} disabled aria-busy="true">
        {dot}
        {walletText.connect}
      </button>
    )
  }

  if (wallet.status === 'disconnected') {
    return (
      <button
        type="button"
        className={buttonClass[variant]}
        onClick={() => wallet.login()}
        disabled={wallet.isLoginPending}
        title={wallet.loginError ?? undefined}
      >
        {dot}
        {wallet.isLoginPending ? walletText.connecting : walletText.connect}
      </button>
    )
  }

  // ── 已登入：按鈕顯示地址與網路，點擊展開選單 ──────────────────────────────
  const expectedName = chainDisplayName(wallet.expectedChainId)
  const short = shortAddress(wallet.address)
  const wrongChain = wallet.status === 'connected' && !wallet.isCorrectChain

  const copyAddress = async () => {
    if (!wallet.address) return
    try {
      await navigator.clipboard.writeText(wallet.address)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  const menu = (
    <div
      className={
        variant === 'desktop'
          ? 'absolute right-0 mt-2 w-72 rounded-xl bg-white border border-gray-100 shadow-lg p-2 z-50'
          : 'mt-2 rounded-xl bg-white border border-gray-100 p-2'
      }
    >
      {wallet.status === 'connected' && wallet.address ? (
        <div className="px-3 py-2 space-y-1">
          <p className="font-mono text-xs text-text-primary break-all">{wallet.address}</p>
          {wallet.walletLabel && <p className="text-xs text-text-muted">{wallet.walletLabel}</p>}
          <p className={`text-xs ${wrongChain ? 'text-red-700' : 'text-text-muted'}`}>
            {walletText.walletOn(chainDisplayName(wallet.chainId))}
            {wrongChain ? `；${walletText.expectedNetwork(expectedName)}` : ''}
          </p>
          {wallet.switchState.state === 'rejected' && (
            <p className="text-xs text-amber-700">{walletText.switchRejected}</p>
          )}
          {wallet.switchState.state === 'unsupported' && wallet.expectedChainId !== null && (
            <p className="text-xs text-amber-700">{walletText.switchUnsupported(wallet.expectedChainId)}</p>
          )}
          {wallet.switchState.state === 'error' && (
            <p className="text-xs text-red-700 break-words">
              {walletText.switchFailed}：{wallet.switchState.message}
            </p>
          )}
          {wallet.accountKind === 'contract' && <p className="text-xs text-amber-700">{walletText.contractWallet}</p>}
          {copyState === 'failed' && <p className="text-xs text-amber-700">{walletText.copyFailed}</p>}
        </div>
      ) : (
        <p className="px-3 py-2 text-xs text-text-muted">{walletText.needsWallet}</p>
      )}

      {wrongChain && (
        <button
          type="button"
          className={menuItemClass}
          onClick={() => void wallet.switchChain()}
          disabled={wallet.switchState.state === 'pending'}
        >
          {wallet.switchState.state === 'pending' ? walletText.switching : walletText.switchTo(expectedName)}
        </button>
      )}

      {wallet.status === 'connected' && (
        <button type="button" className={menuItemClass} onClick={() => void copyAddress()}>
          {copyState === 'copied' ? walletText.copied : walletText.copyAddress}
        </button>
      )}

      {wallet.status === 'no-wallet' && (
        <button type="button" className={menuItemClass} onClick={wallet.connectWallet} disabled={wallet.isLoginPending}>
          {walletText.connectAWallet}
        </button>
      )}

      {wallet.options.length > 1 && (
        <div className="mt-1 pt-1 border-t border-gray-100">
          <p className="px-3 py-1 text-[11px] text-text-muted">{walletText.chooseWallet}</p>
          {wallet.options.map((option) => (
            <button
              key={option.sourceKey}
              type="button"
              className={menuItemClass}
              onClick={() => wallet.selectWallet(option.sourceKey)}
              aria-pressed={option.isActive}
            >
              <span className={option.isActive ? 'font-medium text-text-primary' : ''}>
                {option.isActive ? '● ' : '○ '}
                {option.label}
              </span>
              <span className="font-mono text-xs text-text-muted ml-2">{shortAddress(option.address)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mt-1 pt-1 border-t border-gray-100">
        <button
          type="button"
          className={menuItemClass}
          onClick={() => void wallet.disconnect()}
          disabled={wallet.isDisconnecting}
        >
          {wallet.isDisconnecting ? walletText.disconnecting : walletText.disconnect}
        </button>
      </div>
    </div>
  )

  return (
    <div ref={rootRef} className={variant === 'desktop' ? 'relative' : ''}>
      <button
        type="button"
        className={buttonClass[variant]}
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="true"
      >
        {dot}
        {wallet.status === 'connected' ? (
          <>
            <span className="font-mono">{short ?? walletText.connect}</span>
            <span className={wrongChain ? 'font-semibold underline decoration-dotted' : 'opacity-80'}>
              {wrongChain ? walletText.wrongNetwork : chainDisplayName(wallet.chainId)}
            </span>
          </>
        ) : (
          walletText.connect
        )}
      </button>
      {open && menu}
    </div>
  )
}
