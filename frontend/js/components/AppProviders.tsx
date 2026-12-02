'use client'

/**
 * 全站 Provider（TASK-FE-A2、A3）：React Query ＋ Privy ＋ 目前使用的錢包。
 * 由 index_html/layout.tsx 包住 children；layout 其餘內容不變。
 */
import { useMemo, useState, type ReactNode } from 'react'
import { PrivyProvider, type PrivyClientConfig } from '@privy-io/react-auth'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import LocaleProvider, { LangBoundary, useLocale } from '@/js/components/LocaleProvider'
import PushClickListener from '@/js/components/agent/PushClickListener'
import { walletText } from '@/lang/app'
import { crossChainSourceChains, getKnownChain } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import {
  ActiveWalletContext,
  unavailableWalletState,
  usePrivyActiveWalletState,
} from '@/libs/hooks/useActiveWallet'

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 一律實際送出請求並讓它失敗：瀏覽器回報離線時，預設行為是把查詢停在 paused，
        // 畫面會卡在載入中而沒有任何說明；本機 Gateway 在離線時其實仍可連線。
        networkMode: 'always',
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        // 重試規則由各查詢以 libs/query-policy.ts 指定；未指定者不重試。
        retry: false,
      },
    },
  })
}

function buildPrivyConfig(): PrivyClientConfig {
  const chain = getKnownChain(appConfig.expectedChainId)
  return {
    // Wallet 與 Email 兩種登入方式；兩者都必須在 Privy 後台啟用。
    loginMethods: ['wallet', 'email'],
    // Email 使用者沒有錢包，由 Privy 建立嵌入式錢包（EOA）。
    embeddedWallets: { createOnLogin: 'users-without-wallets' },
    // D12：只支援 EOA。Coinbase Wallet 預設可能開啟智慧合約錢包，這裡限定為 EOA。
    externalWallets: { coinbaseWallet: { connectionOptions: 'eoaOnly' } },
    appearance: { walletChainType: 'ethereum-only' },
    // 預期鏈，加上跨鏈入金的來源鏈（只用於在來源鏈送出燒毀交易；錢包停在來源鏈時仍視為「網路不符」）。
    // 前端未內建該 chainId 的鏈參數時不指定，改由導覽列提示使用者手動切換。
    ...(chain
      ? { defaultChain: chain, supportedChains: [chain, ...crossChainSourceChains(appConfig.expectedChainId)] }
      : {}),
  }
}

function PrivyWalletBridge({ children }: { children: ReactNode }) {
  const state = usePrivyActiveWalletState()
  return <ActiveWalletContext.Provider value={state}>{children}</ActiveWalletContext.Provider>
}

export default function AppProviders({ children }: { children: ReactNode }) {
  return (
    <LocaleProvider>
      <PushClickListener />
      <Providers>{children}</Providers>
    </LocaleProvider>
  )
}

function Providers({ children }: { children: ReactNode }) {
  const { lang } = useLocale()
  const [queryClient] = useState(createQueryClient)
  const privyConfig = useMemo(buildPrivyConfig, [])
  const unavailable = useMemo(
    () =>
      unavailableWalletState(
        appConfig.issues.find((issue) => issue.key === 'NEXT_PUBLIC_PRIVY_APP_ID')?.message ?? walletText.unavailable
      ),
    // 文字依目前語言（appConfig 的訊息是模組載入時產生，維持原文）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lang]
  )

  return (
    <QueryClientProvider client={queryClient}>
      {appConfig.privyAppId ? (
        <PrivyProvider appId={appConfig.privyAppId} config={privyConfig}>
          <PrivyWalletBridge>
            <LangBoundary>{children}</LangBoundary>
          </PrivyWalletBridge>
        </PrivyProvider>
      ) : (
        // 未設定 App ID：不掛載 Privy（空的 App ID 會讓 SDK 直接拋錯），公開資料仍可瀏覽。
        <ActiveWalletContext.Provider value={unavailable}>
          <LangBoundary>{children}</LangBoundary>
        </ActiveWalletContext.Provider>
      )}
    </QueryClientProvider>
  )
}
