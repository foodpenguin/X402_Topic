'use client'

/**
 * 待簽付款的 React 接線（AGENT_APPROVAL_PLAN_2026-12 第 3、7 節）。流程本身在 libs/agent-approval-flow.ts（不含 React），
 * 這裡只做三件事：
 *   - 取得這個瀏覽器的 deviceId、「核准後自動登出 Privy」的偏好（localStorage，讀寫都包 try/catch）；
 *   - 把錢包、Gateway、讀鏈、代理服務接成流程需要的 deps（簽名者在真的要簽名時才向錢包取用，並先請錢包切到部署鏈、確認是 EOA）；
 *   - 把狀態機的狀態接到 React（useSyncExternalStore）。
 * 合約位址只取自建置時釘選的部署（NEXT_PUBLIC_DEPLOYMENT）；沒有釘選就不能簽（flow 的 preflight 與 signingBlockReason 都會擋）。
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  ApprovalFlow,
  type ApprovalChainApi,
  type ApprovalDeps,
  type ApprovalGatewayApi,
  type ApprovalSigner,
  type FlowState,
  type OnchainProvider,
} from '@/libs/agent-approval-flow'
import { agentSessionStore } from '@/libs/agent-service'
import { createApprovalsClient, readAutoLogout, readOrCreateDeviceId, writeAutoLogout, type ApprovalView, type ApprovalsApi } from '@/libs/agent-approvals'
import { fetchAvailableBalance, fetchServerNowSec, issueCredential, prepareLockAuthorization } from '@/libs/api/credential-issue'
import { appConfig, type PinnedDeployment } from '@/libs/config'
import { ERC20_ABI, REGISTRY_ABI } from '@/libs/contracts'
import { pinnedContracts } from '@/libs/environment'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useAllowlistEntries } from '@/libs/hooks/useAgentAllowlist'
import { useWalletSession } from '@/libs/hooks/useTxFlow'
import { readClient, verifyDeployment } from '@/libs/onchain'
import { guardTypedData } from '@/libs/typed-data-guard'

type Address = `0x${string}`

/** 代理服務的付款 API 客戶端；沒有設定代理服務時為 null */
export function useApprovalsApi(): ApprovalsApi | null {
  const baseUrl = appConfig.agentServiceUrl
  return useMemo(() => (baseUrl ? createApprovalsClient({ baseUrl }) : null), [baseUrl])
}

/** 這個瀏覽器的 deviceId。首次繪製時還讀不到 localStorage（伺服器端繪製）：載入後才有值，沒有值之前不要送出任何請求。 */
export function useDeviceId(): string | null {
  const [id, setId] = useState<string | null>(null)
  useEffect(() => setId(readOrCreateDeviceId()), [])
  return id
}

/** 「核准後自動登出 Privy」的偏好（沒存過時：電腦預設開啟、手機主畫面的 App 預設關閉，見 autoLogoutDefault）。 */
export function useAutoLogoutPreference(): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(true)
  useEffect(() => setValue(readAutoLogout()), [])
  const update = useCallback((next: boolean) => {
    setValue(next)
    writeAutoLogout(next)
  }, [])
  return [value, update]
}

/** 鏈上讀供應商（Registry.getProvider）：Registry 位址只取自釘選的部署，不採用 Gateway 或代理服務提供的。 */
export async function readOnchainProvider(pin: Pick<PinnedDeployment, 'chainId' | 'registry'>, address: string): Promise<OnchainProvider> {
  const reader = readClient(pin.chainId)
  const registry = pin.registry as Address
  const registered = await reader.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'isRegistered', args: [address as Address] })
  if (!registered) return { registered: false, isActive: false, endpointUrl: '', stakeAmount: BigInt(0), registeredAt: 0, cooldownEnd: 0 }
  const info = await reader.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getProvider', args: [address as Address] })
  return {
    registered: true,
    isActive: info.isActive,
    endpointUrl: info.endpointUrl,
    stakeAmount: info.stakeAmount,
    registeredAt: Number(info.registeredAt),
    cooldownEnd: Number(info.cooldownEnd),
  }
}

/** 鏈上的 USDC（Vault.getUSDCAddress，已與 Circle 公布的位址核對）與它的 DOMAIN_SEPARATOR。 */
export async function readOnchainUsdc(pin: PinnedDeployment): Promise<{ usdc: string; domainSeparator: string }> {
  const reader = readClient(pin.chainId)
  const { usdc } = await verifyDeployment(reader, pin.chainId, pinnedContracts(pin))
  const domainSeparator = await reader.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'DOMAIN_SEPARATOR' })
  return { usdc, domainSeparator }
}

const gatewayApi: ApprovalGatewayApi = {
  prepare: (args) => prepareLockAuthorization(args),
  issue: (args) => issueCredential(args),
  serverNowSec: () => fetchServerNowSec(),
  availableBalance: (owner) => fetchAvailableBalance(owner),
}

export interface ApprovalController {
  state: FlowState
  begin: () => void
  approve: () => void
  retry: () => void
  reject: () => void
  watch: () => void
  setAck: (key: 'changes' | 'provider' | 'payee', value: boolean) => void
  setCap: (cap: bigint) => boolean
}

/**
 * 一個待簽請求的流程控制器。view 是頁面剛取得的檢視；owner 是登入代理服務的擁有者。
 * 流程狀態只存在這個元件的記憶體：換頁、重新整理後流程中斷（簽名與憑證不留在任何儲存空間）。
 */
export function useApprovalController(args: {
  view: ApprovalView
  owner: string
  deviceId: string
  api: ApprovalsApi
  autoLogout: boolean
}): ApprovalController {
  const { view, owner, deviceId, api, autoLogout } = args
  const wallet = useActiveWallet()
  const getSession = useWalletSession()
  // 白名單：載入中或失敗時是空陣列，照常要求確認
  const allowlist = useAllowlistEntries(owner)

  const makeDeps = (): ApprovalDeps => {
    const pin = appConfig.deployment
    const chain: ApprovalChainApi = {
      readProvider: (address) => {
        if (!pin) throw new Error('no pinned deployment')
        return readOnchainProvider(pin, address)
      },
      readUsdc: () => {
        if (!pin) throw new Error('no pinned deployment')
        return readOnchainUsdc(pin)
      },
    }
    return {
      service: api,
      gateway: gatewayApi,
      chain,
      // 真的要簽名時才取用錢包：先請錢包切到部署鏈、確認是 EOA（useWalletSession），再交給流程
      getSigner: async (): Promise<ApprovalSigner> => {
        if (!pin) throw new Error('no pinned deployment')
        const session = await getSession(pin.chainId)
        return {
          account: session.account,
          // 錢包邊界的最後一道檢查：流程已經檢查過一次（含 USDC 位址），這裡再以釘選的部署確認型別、欄位與 domain 的鏈與 Vault
          signTypedData: (typed) => session.walletClient.signTypedData({ account: session.account, ...guardTypedData(typed) } as never),
        }
      },
      owner,
      deviceId,
      pin,
      getAllowlist: () => allowlist,
      // 最後一個簽名完成、交付之後登出 Privy（清掉 Email 錢包同一台裝置 15 分鐘內免再驗證的狀態）；只對 Email 錢包有意義。
      // 流程還要輪詢結果時，暫時保留代理服務的登入（keepThroughWalletLogout），流程停下時取消（下面的 effect），
      // 錢包仍是登出狀態就照常結束登入。流程已經停下（失敗、取消、離開頁面）時不保留。登出失敗就立刻取消標記。
      afterSigning: async ({ flowContinues }) => {
        if (!(autoLogout && wallet.isEmbedded)) return
        if (flowContinues) agentSessionStore.keepThroughWalletLogout()
        if (!(await wallet.disconnect())) agentSessionStore.releaseKeep()
      },
    }
  }

  const [flow] = useState(() => new ApprovalFlow(makeDeps(), view))
  // 每次繪製後換上最新的依賴（錢包、偏好隨畫面更新）；進行中的流程下一次取用時生效
  useEffect(() => {
    flow.updateDeps(makeDeps())
  })
  // 元件卸載（離開頁面、換擁有者）：進行中的流程停下、不再送出請求，並補做登出 Privy。
  // StrictMode 在開發模式會先卸載再掛載一次，所以掛載時要 attach，取消先前的 dispose。
  useEffect(() => {
    flow.attach()
    return () => flow.dispose()
  }, [flow])

  const state = useSyncExternalStore(flow.subscribe, flow.getState, flow.getState)
  // 流程停下（完成或失敗）或離開頁面：取消「自動登出時保留代理服務登入」的標記，錢包已登出就結束登入。
  // 畫面不會因此消失（ApprovalDetail 在登入失效時仍保留這個流程，重新登入後可按重試）。
  const flowStopped = state.phase === 'finished' || state.phase === 'failed'
  useEffect(() => {
    if (flowStopped) agentSessionStore.releaseKeep()
  }, [flowStopped])
  useEffect(() => () => agentSessionStore.releaseKeep(), [])
  return {
    state,
    begin: useCallback(() => void flow.begin(), [flow]),
    approve: useCallback(() => void flow.approve(), [flow]),
    retry: useCallback(() => void flow.retry(), [flow]),
    reject: useCallback(() => void flow.reject(), [flow]),
    watch: useCallback(() => void flow.watch(), [flow]),
    setAck: useCallback((key, value) => flow.setAck(key, value), [flow]),
    setCap: useCallback((cap) => flow.setCap(cap), [flow]),
  }
}
