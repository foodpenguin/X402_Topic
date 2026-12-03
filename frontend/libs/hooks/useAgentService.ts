'use client'
import { t } from '@/libs/i18n'

/**
 * 代理服務（Backend/agent-service）的 React 接線：是否啟用、登入狀態、SIWE 登入與登出、載入需要登入的資料。
 *
 * 登入狀態在 libs/agent-service.ts 的 agentSessionStore（只在記憶體，全站共用，換頁時保留）。
 * 這個 hook 做三件事：
 *   - 把登入狀態接到 React，並在「登入的帳戶不是目前連線的錢包」、「錢包已登出／斷線」或「權杖到期」時視為未登入，
 *     同時清掉記憶體裡的權杖並盡力通知代理服務（Privy 還在載入時不算，不會誤登出）；
 *   - login()：取得 EOA 錢包（useWalletSession 會請錢包切到部署鏈並確認是 EOA）→ 以 personal_sign 簽 SIWE 訊息；
 *   - 提供 useAgentLoad：登入後才載入資料，401 時回到登入狀態。
 * 沒有設定 NEXT_PUBLIC_AGENT_SERVICE_URL 時 enabled=false，所有操作都不會送出任何請求。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AgentServiceError,
  agentSessionStore,
  createAgentServiceClient,
  describeAgentServiceError,
  endAgentSession,
  resolveLoadState,
  sameAddress,
  sessionEndAction,
  startLoadState,
  usableSession,
  walletIsGone,
  type AgentLoadState,
  type AgentServiceClient,
  type AgentSession,
  type HeldLoad,
} from '@/libs/agent-service'
import { appConfig } from '@/libs/config'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useWalletSession } from '@/libs/hooks/useTxFlow'
import { FlowError, flowErrorMessage } from '@/libs/onchain'
import { adoptPushSubscriptionOnce, releasePushSubscription } from '@/libs/push'
import { isUserRejection } from '@/libs/wallet-select'

export type AgentLoginState =
  /** 沒有設定代理服務的網址 */
  | 'disabled'
  | 'signed-out'
  | 'signing-in'
  | 'signed-in'

export interface AgentServiceState {
  enabled: boolean
  baseUrl: string | null
  client: AgentServiceClient | null
  state: AgentLoginState
  /** 只有 signed-in 時非 null */
  session: AgentSession | null
  /** 登入失敗或登出的說明（使用者取消簽名不算錯誤，不會出現在這裡） */
  error: string | null
  /** 之前登入的帳戶不是目前連線的錢包，或登入已到期（顯示「請重新登入」的原因用） */
  staleReason: 'expired' | 'wallet-changed' | null
  login: () => Promise<void>
  logout: () => Promise<void>
}

/** 錢包回報使用者拒絕（含巢狀的 cause） */
function isCancelled(error: unknown): boolean {
  let current: unknown = error
  for (let i = 0; i < 6 && current; i++) {
    if (isUserRejection(current)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export function useAgentService(): AgentServiceState {
  const baseUrl = appConfig.agentServiceUrl
  const wallet = useActiveWallet()
  const getSession = useWalletSession()
  const client = useMemo(() => (baseUrl ? createAgentServiceClient({ baseUrl }) : null), [baseUrl])
  const stored = useSyncExternalStore(
    agentSessionStore.subscribe,
    () => agentSessionStore.get(),
    () => null
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const loginPending = useRef(false)

  // 權杖到期時重繪（回到登入狀態）
  const [, tick] = useState(0)
  useEffect(() => {
    if (!stored) return
    const wait = Math.max(0, stored.expiresAtMs - Date.now() + 1_000)
    const timer = setTimeout(() => tick((n) => n + 1), Math.min(wait, 2_147_000_000))
    return () => clearTimeout(timer)
  }, [stored])

  const connectedAddress = wallet.status === 'connected' ? wallet.address : null
  const gone = walletIsGone(wallet.status)
  // 核准流程交付後自動登出 Privy、還在輪詢結果時，暫時保留代理服務的登入（agentSessionStore.keepThroughWalletLogout，在登出之前標記）。
  // 以訂閱讀取：流程停下取消標記時要立刻重新判斷（下面的 effect 會結束登入）
  const kept = useSyncExternalStore(
    agentSessionStore.subscribe,
    () => agentSessionStore.isKeptThroughWalletLogout(),
    () => false
  )
  const session = usableSession(stored, connectedAddress, Date.now(), gone, kept)

  // 錢包換成另一個帳戶，或錢包已登出／斷線：舊帳戶的權杖不再留在記憶體（經 store 清除，所有用到登入狀態的頁面都會看到），
  // 並盡力撤銷這個登入。推播訂閱只在換帳戶時釋放。核准流程自動登出 Privy 後、流程還在輪詢時暫不結束，流程停下才結束，見 sessionEndAction。
  // 錢包還在載入（loading）時不處理：重新整理後恢復連線需要時間。
  const clientRef = useRef(client)
  clientRef.current = client
  useEffect(() => {
    // 標記在登出 Privy 之前設定（錢包這時還連著），所以這裡不能因為「同一個帳戶還連著」就取消它；取消由核准流程在停下時做
    const action = sessionEndAction(stored, connectedAddress, gone, kept)
    if (!stored || !action) return
    void endAgentSession({
      session: stored,
      releasePush: action.releasePush ? (token) => (baseUrl ? releasePushSubscription(baseUrl, token) : Promise.resolve()) : undefined,
      revoke: (s) => clientRef.current?.revokeSession(s) ?? Promise.resolve(),
    })
  }, [stored, connectedAddress, gone, kept, baseUrl])

  const staleReason: AgentServiceState['staleReason'] =
    session || !stored ? null : (gone && !kept) || (connectedAddress !== null && !sameAddress(stored.address, connectedAddress)) ? 'wallet-changed' : 'expired'

  const login = useCallback(async () => {
    if (!client || loginPending.current) return
    loginPending.current = true
    setBusy(true)
    setError(null)
    try {
      const chainId = appConfig.expectedChainId
      if (chainId === null) throw new FlowError(t("前端的 NEXT_PUBLIC_CHAIN_ID 設定無效，無法登入。"))
      // 簽名前先確認是 EOA、並請錢包切到部署鏈（D12；SIWE 訊息的 Chain ID 就是部署鏈）
      const walletSession = await getSession(chainId)
      const signedIn = await client.signIn({
        address: walletSession.account,
        // 訊息的網址以「這個網站自己」為準，代理服務回傳的值只用來核對
        expected: { host: window.location.host, origin: window.location.origin, chainId },
        signMessage: (message) => walletSession.walletClient.signMessage({ account: walletSession.account, message }),
      })
      // 這個瀏覽器若已有推播訂閱（上一個帳戶開啟的），改登記到剛登入的帳戶；失敗不影響登入（/agent 頁的推播卡片會顯示狀態）
      if (baseUrl) void adoptPushSubscriptionOnce(baseUrl, signedIn.token).catch(() => {})
    } catch (e) {
      // 使用者在錢包取消簽名：回到未登入，不顯示錯誤
      if (isCancelled(e)) setError(null)
      else setError(e instanceof AgentServiceError ? describeAgentServiceError(e) : flowErrorMessage(e))
    } finally {
      loginPending.current = false
      setBusy(false)
    }
  }, [client, baseUrl, getSession])

  const logout = useCallback(async () => {
    setError(null)
    // 先清本機的權杖，再讓代理服務不再把推播送給這個帳戶、撤銷權杖（都是盡力而為；本機已忘掉權杖，伺服器端的登入會自己到期）
    await endAgentSession({
      session: agentSessionStore.get(),
      releasePush: (token) => (baseUrl ? releasePushSubscription(baseUrl, token) : Promise.resolve()),
      revoke: (s) => client?.revokeSession(s) ?? Promise.resolve(),
    })
  }, [client, baseUrl])

  const state: AgentLoginState = !baseUrl ? 'disabled' : busy ? 'signing-in' : session ? 'signed-in' : 'signed-out'
  return { enabled: baseUrl !== null, baseUrl, client, state, session, error, staleReason, login, logout }
}

export type { AgentLoadState }

/**
 * 登入後載入一筆資料（例如客戶端清單）。沒有登入或 load 為 null 時是 idle，不送出請求；
 * `key` 變了（換帳戶、換請求編號）會重新載入；reload() 手動重新載入。
 * 401 時代理服務客戶端已清掉登入狀態，畫面會回到登入卡片，這裡同時回報錯誤說明。
 */
export function useAgentLoad<T>(load: (() => Promise<T>) | null, key: string): AgentLoadState<T> & { reload: () => void } {
  // 狀態記著它是為哪個 key 載入的：key 變了（換請求編號、換帳戶），舊 key 的資料不能再被當成目前的資料
  // （授權頁用它決定「同意」要送出哪一個請求）。同一個 key 的 reload() 才保留舊資料，避免畫面閃爍。
  const [held, setHeld] = useState<HeldLoad<T>>({ key, state: { status: 'idle', data: null, error: null } })
  const [version, setVersion] = useState(0)
  const loadRef = useRef(load)
  loadRef.current = load
  const enabled = load !== null

  useEffect(() => {
    const fn = loadRef.current
    if (!enabled || !fn) {
      setHeld({ key, state: { status: 'idle', data: null, error: null } })
      return
    }
    let cancelled = false
    setHeld((prev) => startLoadState(prev, key))
    fn().then(
      (data) => {
        if (!cancelled) setHeld({ key, state: { status: 'ready', data, error: null } })
      },
      (e: unknown) => {
        if (!cancelled) setHeld({ key, state: { status: 'error', data: null, error: e instanceof AgentServiceError ? describeAgentServiceError(e) : flowErrorMessage(e) } })
      }
    )
    return () => {
      cancelled = true
    }
  }, [enabled, key, version])

  const reload = useCallback(() => setVersion((n) => n + 1), [])
  // key 變了、effect 還沒跑的這一次繪製：不回傳舊 key 的任何資料
  return { ...resolveLoadState(held, key, enabled), reload }
}
