'use client'
import { t } from '@/libs/i18n'

/**
 * 目前使用的錢包（TASK-FE-A2）。
 *
 * 「登入」在本系統只代表「取得一個可簽名的錢包地址」。Gateway 沒有 session，
 * 不信任也不讀取 Privy token；Privy 的登入狀態絕不可被當成後端認證。
 * 本階段沒有任何簽名或交易，地址只用來決定要查詢哪個帳戶的公開資料。
 *
 * 選擇哪一個錢包的規則與其依據寫在 libs/wallet-select.ts。
 * 使用的 Privy API（@privy-io/react-auth 1.99.1，以安裝版本的 dist/dts 核對）：
 *   usePrivy()       → ready / authenticated / user / logout / connectWallet
 *   useWallets()     → wallets（所有已連線的 EVM 錢包）/ ready
 *   useLogin()       → login(options) 與 onComplete / onError 回呼
 *   useModalStatus() → isOpen（Privy 視窗是否開啟，用於防止重複觸發）
 *   ConnectedWallet  → address / chainId（CAIP-2）/ linked / connectedAt / switchChain / getEthereumProvider
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useLogin, useModalStatus, usePrivy, useWallets, type ConnectedWallet } from '@privy-io/react-auth'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { walletText } from '@/lang/app'
import { getKnownChain, parseCaip2 } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import { isStaleAccountQueryKey, queryKeys } from '@/libs/query-keys'
import {
  classifyAccountCode,
  isUserRejection,
  ownedWallets,
  selectActiveWallet,
  walletSourceKey,
  type AccountKind,
} from '@/libs/wallet-select'

export type WalletStatus =
  /** 登入功能無法使用（未設定 App ID、Privy 初始化逾時）。 */
  | 'unavailable'
  /** Privy 尚未就緒。 */
  | 'loading'
  /** 未登入。 */
  | 'disconnected'
  /** 已登入，但沒有任何已連線的錢包。 */
  | 'no-wallet'
  /** 已登入且有可用地址。 */
  | 'connected'

export type SwitchState =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'rejected' }
  | { state: 'unsupported' }
  | { state: 'error'; message: string }

export interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>
}

export interface WalletOption {
  sourceKey: string
  address: string
  label: string
  isEmbedded: boolean
  isActive: boolean
}

export interface ActiveWalletState {
  status: WalletStatus
  unavailableReason: string | null
  /** 只有 status 為 connected 時非 null。 */
  address: string | null
  /** 錢包目前所在的鏈；無法判讀時為 null。 */
  chainId: number | null
  expectedChainId: number | null
  isCorrectChain: boolean
  walletLabel: string | null
  isEmbedded: boolean
  /** EOA／合約錢包；只在正確的鏈上檢查，其餘為 unknown。 */
  accountKind: AccountKind
  /** 重新查詢帳戶型別（查詢失敗而停在 unknown 時使用） */
  recheckAccountKind: () => void
  options: WalletOption[]
  selectWallet: (sourceKey: string) => void
  login: (method?: 'wallet' | 'email') => void
  isLoginPending: boolean
  loginError: string | null
  connectWallet: () => void
  switchChain: () => Promise<void>
  switchState: SwitchState
  /**
   * 目前錢包的 EIP-1193 provider；沒有可用錢包時為 null。
   * 只給需要送交易的元件使用（跨鏈入金）。送出前由呼叫端確認帳戶與鏈。
   */
  getProvider: () => Promise<Eip1193Provider | null>
  /** 把錢包切到指定的鏈（必須是登入元件已知的鏈）。失敗時拋出，使用者拒絕時拋出的錯誤可用 isUserRejection 判斷。 */
  switchToChain: (chainId: number) => Promise<void>
  /** 登出 Privy。回傳是否真的登出：登出失敗、或已有一個登出在進行中時回傳 false（呼叫端據此還原自己的標記） */
  disconnect: () => Promise<boolean>
  isDisconnecting: boolean
}

const noop = () => {}
const asyncNoop = async () => {}

export function unavailableWalletState(reason: string): ActiveWalletState {
  return {
    status: 'unavailable',
    unavailableReason: reason,
    address: null,
    chainId: null,
    expectedChainId: appConfig.expectedChainId,
    isCorrectChain: false,
    walletLabel: null,
    isEmbedded: false,
    accountKind: 'unknown',
    recheckAccountKind: noop,
    options: [],
    selectWallet: noop,
    login: noop,
    isLoginPending: false,
    loginError: null,
    connectWallet: noop,
    switchChain: asyncNoop,
    switchState: { state: 'idle' },
    getProvider: async () => null,
    switchToChain: async () => {
      throw new Error(walletText.unavailable)
    },
    disconnect: async () => false,
    isDisconnecting: false,
  }
}

export const ActiveWalletContext = createContext<ActiveWalletState | null>(null)

/** 取得目前使用的錢包狀態。必須在 AppProviders 之內使用。 */
export function useActiveWallet(): ActiveWalletState {
  const value = useContext(ActiveWalletContext)
  if (!value) throw new Error(t("useActiveWallet 必須在 AppProviders 之內使用"))
  return value
}

const PREFERRED_SOURCE_STORAGE_KEY = 'x402:preferred-wallet-source'
const PRIVY_READY_TIMEOUT_MS = 15_000

function readStoredSource(): string | null {
  try {
    return window.sessionStorage.getItem(PREFERRED_SOURCE_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStoredSource(value: string | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(PREFERRED_SOURCE_STORAGE_KEY)
    else window.sessionStorage.setItem(PREFERRED_SOURCE_STORAGE_KEY, value)
  } catch {
    // sessionStorage 不可用時只是不記住選擇，不影響功能。
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 200)
  return walletText.switchFailed
}

/**
 * 由 Privy 的狀態計算 ActiveWalletState。只能在 PrivyProvider 之內呼叫，
 * 全站只呼叫一次（AppProviders），其他元件一律透過 useActiveWallet() 讀取，
 * 這樣登入中、切鏈中等 pending 狀態只有一份，按鈕才不會被重複觸發。
 */
export function usePrivyActiveWalletState(): ActiveWalletState {
  const { ready, authenticated, user, logout, connectWallet: privyConnectWallet } = usePrivy()
  const { wallets, ready: walletsReady } = useWallets()
  const { isOpen: isModalOpen } = useModalStatus()
  const queryClient = useQueryClient()
  const expectedChainId = appConfig.expectedChainId

  // ── 登入：pending 防重複、取消不算錯誤 ───────────────────────────────────
  const [isLoginPending, setLoginPending] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  const { login: privyLogin } = useLogin({
    onComplete: () => {
      setLoginPending(false)
      setLoginError(null)
    },
    onError: (code) => {
      setLoginPending(false)
      const text = String(code)
      // 使用者自行關閉登入視窗：留在原頁，不顯示錯誤。
      setLoginError(text === 'exited_auth_flow' ? null : walletText.loginFailed(text))
    },
  })

  // Privy 視窗關閉但沒有觸發回呼時（例如只連線未登入），也要解除 pending。
  const wasModalOpen = useRef(false)
  useEffect(() => {
    if (wasModalOpen.current && !isModalOpen) setLoginPending(false)
    wasModalOpen.current = isModalOpen
  }, [isModalOpen])

  const login = useCallback(
    (method?: 'wallet' | 'email') => {
      if (!ready || isLoginPending || isModalOpen) return
      if (authenticated) {
        // 已登入但沒有錢包時，改為連接錢包；重複呼叫 login() 沒有意義。
        privyConnectWallet()
        return
      }
      setLoginError(null)
      setLoginPending(true)
      privyLogin(method ? { loginMethods: [method] } : undefined)
    },
    [ready, isLoginPending, isModalOpen, authenticated, privyConnectWallet, privyLogin]
  )

  const connectWallet = useCallback(() => {
    if (!ready || isModalOpen) return
    privyConnectWallet()
  }, [ready, isModalOpen, privyConnectWallet])

  // ── Privy 初始化逾時（App ID 無效、來源未列入允許清單、網路被擋）──────────
  const [readyTimedOut, setReadyTimedOut] = useState(false)
  useEffect(() => {
    if (ready) {
      setReadyTimedOut(false)
      return
    }
    const timer = setTimeout(() => setReadyTimedOut(true), PRIVY_READY_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [ready])

  // ── 選擇目前使用的錢包（規則見 libs/wallet-select.ts）────────────────────
  const [preferredSourceKey, setPreferredSourceKey] = useState<string | null>(null)
  useEffect(() => {
    setPreferredSourceKey(readStoredSource())
  }, [])

  const selectWallet = useCallback((sourceKey: string) => {
    setPreferredSourceKey(sourceKey)
    writeStoredSource(sourceKey)
  }, [])

  // 只採用屬於登入者的錢包：瀏覽器裡自動重連、但沒有連結到這個帳戶的外部錢包不列出、不能選（libs/wallet-select.ts 的 ownedWallets）
  const evmWallets = useMemo(() => ownedWallets(wallets.filter((wallet) => wallet.type === 'ethereum')), [wallets])
  const primaryAddress = user?.wallet?.address ?? null
  const activeWallet: ConnectedWallet | null = useMemo(
    () => selectActiveWallet(evmWallets, { preferredSourceKey, primaryAddress }),
    [evmWallets, preferredSourceKey, primaryAddress]
  )

  let status: WalletStatus
  if (!ready) status = readyTimedOut ? 'unavailable' : 'loading'
  else if (!authenticated) status = 'disconnected'
  else if (!walletsReady) status = 'loading'
  else if (!activeWallet) status = 'no-wallet'
  else status = 'connected'

  const address = status === 'connected' && activeWallet ? activeWallet.address : null
  const chainId = status === 'connected' && activeWallet ? parseCaip2(activeWallet.chainId) : null
  const isCorrectChain = chainId !== null && expectedChainId !== null && chainId === expectedChainId
  const isEmbedded = activeWallet?.walletClientType === 'privy'

  // ── 切換帳戶／登出：取消並清除其他帳戶的查詢 ─────────────────────────────
  // 鍵本身已含地址，舊帳戶的資料不可能被新帳戶讀到；這裡再主動中止進行中的請求並釋放快取。
  // 只處理「不是目前帳戶」的鍵：子元件的 effect 先於這個 effect 執行，新帳戶的查詢此時可能已經開始。
  const accountKey = address ? address.toLowerCase() : null
  const previousAccountKey = useRef<string | null>(null)
  useEffect(() => {
    if (previousAccountKey.current === accountKey) return
    previousAccountKey.current = accountKey
    const filter = { predicate: (query: { queryKey: readonly unknown[] }) => isStaleAccountQueryKey(query.queryKey, accountKey) }
    void queryClient.cancelQueries(filter)
    queryClient.removeQueries(filter)
  }, [accountKey, queryClient])

  // ── 切鏈：pending 防重複；拒絕不是錯誤 ───────────────────────────────────
  const [switchState, setSwitchState] = useState<SwitchState>({ state: 'idle' })
  const switchPending = useRef(false)
  useEffect(() => {
    // 帳戶或網路變了，上一次切鏈的結果訊息就不再適用。
    setSwitchState({ state: 'idle' })
  }, [accountKey, chainId])

  const switchChain = useCallback(async () => {
    if (!activeWallet || expectedChainId === null || switchPending.current) return
    if (!getKnownChain(expectedChainId)) {
      setSwitchState({ state: 'unsupported' })
      return
    }
    switchPending.current = true
    setSwitchState({ state: 'pending' })
    try {
      await activeWallet.switchChain(expectedChainId)
      setSwitchState({ state: 'idle' })
    } catch (error) {
      setSwitchState(isUserRejection(error) ? { state: 'rejected' } : { state: 'error', message: errorMessage(error) })
    } finally {
      switchPending.current = false
    }
  }, [activeWallet, expectedChainId])

  const getProvider = useCallback(async (): Promise<Eip1193Provider | null> => {
    if (!activeWallet) return null
    return (await activeWallet.getEthereumProvider()) as Eip1193Provider
  }, [activeWallet])

  const switchToChain = useCallback(
    async (targetChainId: number) => {
      if (!activeWallet) throw new Error(walletText.needsWallet)
      if (!getKnownChain(targetChainId)) throw new Error(walletText.switchUnsupported(targetChainId))
      await activeWallet.switchChain(targetChainId)
    },
    [activeWallet]
  )

  // ── 中斷連線 ─────────────────────────────────────────────────────────────
  const [isDisconnecting, setDisconnecting] = useState(false)
  const disconnectPending = useRef(false)
  const disconnect = useCallback(async (): Promise<boolean> => {
    if (disconnectPending.current) return false
    disconnectPending.current = true
    setDisconnecting(true)
    try {
      await logout()
      setPreferredSourceKey(null)
      writeStoredSource(null)
      return true
    } catch {
      // 登出失敗時維持原狀態，使用者可再按一次。
      return false
    } finally {
      disconnectPending.current = false
      setDisconnecting(false)
    }
  }, [logout])

  // ── EOA 檢查（D12）─────────────────────────────────────────────────────
  // 嵌入式錢包必為 EOA，不需查。外部錢包只在正確的鏈上查 eth_getCode（合約錢包的程式碼是逐鏈部署的）。
  const kindQuery = useQuery({
    queryKey: queryKeys.walletKind(chainId ?? 0, address ?? ''),
    queryFn: async (): Promise<AccountKind> => {
      if (!activeWallet || !address) return 'unknown'
      const provider = await activeWallet.getEthereumProvider()
      const code = await provider.request({ method: 'eth_getCode', params: [address, 'latest'] })
      return classifyAccountCode(code)
    },
    enabled: status === 'connected' && isCorrectChain && !isEmbedded,
    // 查不到時帳戶型別是 unknown，簽名會被擋（FP-10）；暫時性的 RPC 錯誤多試兩次
    retry: 2,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
  const accountKind: AccountKind = isEmbedded && status === 'connected' ? 'eoa' : kindQuery.data ?? 'unknown'

  const options: WalletOption[] = useMemo(
    () =>
      evmWallets.map((wallet) => ({
        sourceKey: walletSourceKey(wallet),
        address: wallet.address,
        label: wallet.walletClientType === 'privy' ? walletText.embeddedWallet : wallet.meta?.name || wallet.walletClientType,
        isEmbedded: wallet.walletClientType === 'privy',
        isActive: activeWallet !== null && wallet === activeWallet,
      })),
    [evmWallets, activeWallet]
  )

  return {
    status,
    unavailableReason: status === 'unavailable' ? walletText.privyTimeout : null,
    address,
    chainId,
    expectedChainId,
    isCorrectChain,
    walletLabel: activeWallet
      ? isEmbedded
        ? walletText.embeddedWallet
        : activeWallet.meta?.name || activeWallet.walletClientType
      : null,
    isEmbedded: Boolean(isEmbedded),
    accountKind,
    recheckAccountKind: () => {
      void kindQuery.refetch()
    },
    options: status === 'connected' ? options : [],
    selectWallet,
    login,
    isLoginPending: isLoginPending || isModalOpen,
    loginError,
    connectWallet,
    switchChain,
    switchState,
    getProvider,
    switchToChain,
    disconnect,
    isDisconnecting,
  }
}
