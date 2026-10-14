'use client'

/**
 * 頁面上方的帳戶列：顯示正在檢視哪個地址（錢包或唯讀），並可切換為唯讀檢視其他地址。
 * 唯讀檢視只讀取公開資料（D18），不提供任何需要簽名的操作。
 */
import { useState, type FormEvent } from 'react'
import { Eye, Search, X } from 'lucide-react'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText } from '@/js/components/ui/primitives'
import WalletNotice from '@/js/components/status/WalletNotice'
import Notice from '@/js/components/status/Notice'
import { isAddressLike } from '@/libs/format'
import type { ViewedAccount } from '@/libs/hooks/useViewedAccount'

/**
 * walletNotice=false：頁面本身有需要簽名的操作，連線提示由操作區（ActionGate）顯示，這裡不重複。
 */
export default function AccountBar({ account, walletNotice = true }: { account: ViewedAccount; walletNotice?: boolean }) {
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const valid = isAddressLike(input.trim())

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!valid) return
    account.setWatch(input.trim())
    setOpen(false)
    setInput('')
  }

  return (
    <div className="space-y-3">
      {account.invalidWatch && (
        <Notice tone="warning">
          <p>網址中的地址格式不正確（{account.invalidWatch.slice(0, 48)}），已改為顯示錢包的資料。</p>
        </Notice>
      )}

      {account.mode === 'watch' ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm">
          <Eye size={16} className="text-sky-700" aria-hidden />
          <span className="font-medium text-sky-900">唯讀檢視</span>
          <span className="inline-flex items-center gap-2">
            <AddressAvatar address={account.address as string} size={18} />
            <AddressText address={account.address} />
          </span>
          <span className="text-xs text-sky-800">只顯示公開資料，不能進行任何需要簽名的操作。</span>
          <button type="button" className="btn-ghost btn-sm ml-auto" onClick={() => account.setWatch(null)}>
            <X size={14} aria-hidden />
            結束唯讀檢視
          </button>
        </div>
      ) : (
        walletNotice && <WalletNotice wallet={account.wallet} />
      )}

      {account.mode !== 'watch' && (
        <div>
          {open ? (
            <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <label htmlFor="watch-address" className="sr-only">
                要檢視的地址
              </label>
              <input
                id="watch-address"
                className="input font-mono sm:max-w-md"
                placeholder="0x… 輸入要唯讀檢視的地址（例如 AI 代理的錢包）"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                autoFocus
                spellCheck={false}
                autoComplete="off"
              />
              <div className="flex gap-2">
                <button type="submit" className="btn-primary btn-sm" disabled={!valid}>
                  檢視
                </button>
                <button type="button" className="btn-ghost btn-sm" onClick={() => setOpen(false)}>
                  取消
                </button>
              </div>
            </form>
          ) : (
            <button type="button" className="btn-ghost btn-sm !px-0 hover:!bg-transparent" onClick={() => setOpen(true)}>
              <Search size={14} aria-hidden />
              唯讀檢視其他地址
            </button>
          )}
        </div>
      )}
    </div>
  )
}
