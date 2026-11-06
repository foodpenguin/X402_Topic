'use client'
import { t } from '@/libs/i18n'

/**
 * 頁首的錢包按鈕（TASK-FE-A2）。未連線時點擊即開啟登入；
 * 連線後顯示縮寫地址，點擊展開：完整地址、網路、複製地址、切換網路、選擇錢包、中斷連線。
 *
 * 使用者必須知道目前以哪個地址、哪條鏈檢視資料，否則無法判斷數字屬於誰；
 * 中斷連線則是切換帳戶與清除資料的必要入口。
 */
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, LogOut, Repeat, Wallet } from 'lucide-react'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { walletText } from '@/lang/app'
import { chainDisplayName } from '@/libs/chains'
import { shortAddress } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'

const menuItemClass =
  'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-text-secondary hover:bg-surface-muted hover:text-ink disabled:opacity-50'

export default function WalletControl() {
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

  // ── 未連線 ────────────────────────────────────────────────────────────────
  if (wallet.status === 'unavailable') {
    return (
      <button type="button" className="btn-secondary btn-sm" disabled title={wallet.unavailableReason ?? walletText.unavailable}>
        <Wallet size={15} aria-hidden />
        {walletText.connect}
      </button>
    )
  }

  if (wallet.status === 'loading') {
    return (
      <button type="button" className="btn-secondary btn-sm" disabled aria-busy="true">
        <Wallet size={15} aria-hidden />
        {walletText.connect}
      </button>
    )
  }

  if (wallet.status === 'disconnected') {
    return (
      <button
        type="button"
        className="btn-secondary btn-sm"
        onClick={() => wallet.login()}
        disabled={wallet.isLoginPending}
        title={wallet.loginError ?? undefined}
      >
        <Wallet size={15} aria-hidden />
        {wallet.isLoginPending ? walletText.connecting : walletText.connect}
      </button>
    )
  }

  // ── 已登入 ────────────────────────────────────────────────────────────────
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

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        className="btn-secondary btn-sm !pl-1.5"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="true"
        title={wallet.address ?? undefined}
      >
        {wallet.status === 'connected' && wallet.address ? (
          <>
            <AddressAvatar address={wallet.address} size={20} />
            <span className="font-mono text-[0.8125rem]">{short}</span>
            {wrongChain && <span className="badge-warning !px-1.5 !py-0 text-2xs">{walletText.wrongNetwork}</span>}
          </>
        ) : (
          <span className="pl-1.5">{walletText.needsWallet}</span>
        )}
        <ChevronDown size={14} className="text-text-muted" aria-hidden />
      </button>

      {open && (
        <div className="absolute right-0 z-50 mt-2 w-[calc(100vw-2rem)] max-w-xs rounded-[12px] bg-surface p-1.5 shadow-pop sm:w-80">
          {wallet.status === 'connected' && wallet.address ? (
            <div className="space-y-2 px-2.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <AddressAvatar address={wallet.address} size={28} />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">{wallet.walletLabel ?? walletText.connect}</p>
                  <p className="text-xs text-text-muted">{walletText.walletOn(chainDisplayName(wallet.chainId))}</p>
                </div>
              </div>
              <p className="address break-all rounded-md bg-surface-subtle px-2 py-1.5 text-xs">{wallet.address}</p>
              {wrongChain && <p className="text-xs text-amber-800">{walletText.expectedNetwork(expectedName)}</p>}
              {wallet.switchState.state === 'rejected' && <p className="text-xs text-amber-800">{walletText.switchRejected}</p>}
              {wallet.switchState.state === 'unsupported' && wallet.expectedChainId !== null && (
                <p className="text-xs text-amber-800">{walletText.switchUnsupported(wallet.expectedChainId)}</p>
              )}
              {wallet.switchState.state === 'error' && (
                <p className="break-words text-xs text-red-700">
                  {walletText.switchFailed}{t("：")}{wallet.switchState.message}
                </p>
              )}
              {wallet.accountKind === 'contract' && <p className="text-xs text-amber-800">{walletText.contractWallet}</p>}
              {copyState === 'failed' && <p className="text-xs text-amber-800">{walletText.copyFailed}</p>}
            </div>
          ) : (
            <p className="px-2.5 py-2 text-xs text-text-muted">{walletText.needsWallet}</p>
          )}

          <div className="border-t-2 border-dashed border-line pt-1">
            {wrongChain && (
              <button
                type="button"
                className={menuItemClass}
                onClick={() => void wallet.switchChain()}
                disabled={wallet.switchState.state === 'pending'}
              >
                <Repeat size={15} aria-hidden />
                {wallet.switchState.state === 'pending' ? walletText.switching : walletText.switchTo(expectedName)}
              </button>
            )}
            {wallet.status === 'connected' && (
              <button type="button" className={menuItemClass} onClick={() => void copyAddress()}>
                {copyState === 'copied' ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
                {copyState === 'copied' ? walletText.copied : walletText.copyAddress}
              </button>
            )}
            {wallet.status === 'no-wallet' && (
              <button type="button" className={menuItemClass} onClick={wallet.connectWallet} disabled={wallet.isLoginPending}>
                <Wallet size={15} aria-hidden />
                {walletText.connectAWallet}
              </button>
            )}
          </div>

          {wallet.options.length > 1 && (
            <div className="mt-1 border-t-2 border-dashed border-line pt-1">
              <p className="px-2.5 py-1 eyebrow">{walletText.chooseWallet}</p>
              {wallet.options.map((option) => (
                <button
                  key={option.sourceKey}
                  type="button"
                  className={menuItemClass}
                  onClick={() => wallet.selectWallet(option.sourceKey)}
                  aria-pressed={option.isActive}
                >
                  <span className={`dot ${option.isActive ? 'text-emerald-600' : 'text-gray-300'}`} aria-hidden />
                  <span className={option.isActive ? 'font-medium text-ink' : ''}>{option.label}</span>
                  <span className="ml-auto address text-xs">{shortAddress(option.address)}</span>
                </button>
              ))}
            </div>
          )}

          <div className="mt-1 border-t-2 border-dashed border-line pt-1">
            <button type="button" className={menuItemClass} onClick={() => void wallet.disconnect()} disabled={wallet.isDisconnecting}>
              <LogOut size={15} aria-hidden />
              {wallet.isDisconnecting ? walletText.disconnecting : walletText.disconnect}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
