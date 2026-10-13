'use client'

/**
 * 頁面要顯示哪個地址的資料。
 *
 * - 預設是目前連線的錢包。
 * - 網址帶 `?address=0x…` 時改為「唯讀檢視」該地址：AI 代理的金鑰通常在伺服器上，
 *   營運者需要不匯入金鑰就能查看代理的餘額與憑證。Gateway 的讀取端點本來就公開（D18），
 *   唯讀檢視不提供任何需要簽名的操作。
 */
import { useCallback } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { isAddressLike } from '@/libs/format'
import { useActiveWallet, type ActiveWalletState } from '@/libs/hooks/useActiveWallet'

export interface ViewedAccount {
  /** 要查詢的地址；沒有可用地址時為 null */
  address: string | null
  mode: 'wallet' | 'watch' | 'none'
  /** 網址帶了 address 參數但格式不正確 */
  invalidWatch: string | null
  wallet: ActiveWalletState
  /** 以唯讀方式檢視指定地址；傳 null 回到錢包 */
  setWatch: (address: string | null) => void
}

export function useViewedAccount(): ViewedAccount {
  const wallet = useActiveWallet()
  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname() ?? '/'

  const raw = params?.get('address')?.trim() ?? ''
  const watch = raw !== '' && isAddressLike(raw) ? raw : null
  const invalidWatch = raw !== '' && !watch ? raw : null

  const setWatch = useCallback(
    (address: string | null) => {
      router.replace(address ? `${pathname}?address=${address}` : pathname, { scroll: false })
    },
    [router, pathname]
  )

  if (watch) return { address: watch, mode: 'watch', invalidWatch: null, wallet, setWatch }
  if (wallet.status === 'connected' && wallet.address) {
    return { address: wallet.address, mode: 'wallet', invalidWatch, wallet, setWatch }
  }
  return { address: null, mode: 'none', invalidWatch, wallet, setWatch }
}
