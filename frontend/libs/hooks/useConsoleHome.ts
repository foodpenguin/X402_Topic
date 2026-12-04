'use client'

/**
 * 「主控台」要去哪裡：錢包已連線且已選過身分時是該身分的首頁，否則是選身分頁（/console）。
 * 頁首的連結與 /console 的自動導向共用這一個判斷（規則在 libs/console-nav.ts）。
 * 供應商身分才需要問 Gateway；使用者身分、沒有選過身分或沒有錢包時不送出任何請求。
 */
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useConsoleRole } from '@/libs/hooks/useConsoleRole'
import { useProviderIdentity } from '@/libs/hooks/useProviderIdentity'
import { resolveConsoleHome, type ConsoleHome } from '@/libs/console-nav'
import type { ProviderLookup } from '@/libs/provider-identity'
import type { ConsoleRole } from '@/libs/role'

export function useConsoleHome(): { home: ConsoleHome; role: ConsoleRole | null; roleLoaded: boolean; walletLoading: boolean; provider: ProviderLookup } {
  const wallet = useActiveWallet()
  const { role, loaded } = useConsoleRole()
  const connected = wallet.status === 'connected' && !!wallet.address
  const { lookup } = useProviderIdentity(role === 'provider')
  const home = resolveConsoleHome({ role, connected, provider: lookup })
  return { home, role, roleLoaded: loaded, walletLoading: wallet.status === 'loading', provider: lookup }
}
