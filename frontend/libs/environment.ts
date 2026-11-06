import { t } from '@/libs/i18n'
/**
 * 啟動一致性檢查（TASK-FE-A1）：把「前端設定」與「GET /meta 的結果」收斂成單一環境狀態。
 * 本檔為純函式，可直接以 node 測試。
 *
 * 只有 `ready` 才允許送出業務資料查詢。其他狀態下畫面顯示原因並暫停業務資料，
 * 因為設定與 Gateway 不一致時，畫面上的任何餘額都屬於另一個環境。
 *
 * 建置時釘選部署位址（NEXT_PUBLIC_DEPLOYMENT，FIX_PLAN FP-2、F-2、N-11）時另有兩個狀態：
 *   deployment-mismatch  `/meta` 回報的地址與釘選值不同：停止業務資料與需要 Gateway 的操作
 *   offline              從未取得 `/meta`（Gateway 停機）
 * 有釘選時，只要 Gateway 不可用或不可信（offline、deployment-mismatch、chain-mismatch、invalid-meta），
 * Exit、續送已保存的出金憑證與爭議的鏈上操作一律改用釘選位址與公開 RPC 繼續運作：被入侵的 Gateway
 * 只要回報錯誤的資料就能讓網站的 Exit 失效，正是退路要防的情況。其餘需要 Gateway 的功能停止。
 * 沒有釘選時維持原行為（取不到 meta 即 unavailable），合約地址信任 `/meta`，畫面另行揭露。
 */
import type { ApiError } from './api/errors'
import type { Meta, MetaContracts } from './api/types'
import type { AppConfig, ConfigIssue, PinnedDeployment } from './config'
import { USDC_DECIMALS } from './format'
import type { DeploymentScope } from './query-keys'

export type EnvironmentState =
  | { status: 'config-error'; issues: ConfigIssue[] }
  | { status: 'loading' }
  /** 從未成功取得 meta，且沒有釘選的部署位址。 */
  | { status: 'unavailable'; error: ApiError }
  /** pinned：有釘選時鏈上退路仍以它運作 */
  | { status: 'chain-mismatch'; expectedChainId: number; gatewayChainId: number; pinned: PinnedDeployment | null }
  /** meta 內容自相矛盾或與前端假設不符（例如 USDC 小數位不是 6）。 */
  | { status: 'invalid-meta'; reason: string; pinned: PinnedDeployment | null }
  /** meta 回報的合約地址與建置時釘選的不同：停止業務資料與需要 Gateway 的操作；鏈上退路以釘選值運作。 */
  | { status: 'deployment-mismatch'; problems: string[]; pinned: PinnedDeployment }
  /** 從未成功取得 meta，但有釘選的部署位址：只開放不需要 Gateway 的鏈上操作。 */
  | { status: 'offline'; deployment: PinnedDeployment; scope: DeploymentScope; error: ApiError }
  | {
      status: 'ready'
      meta: Meta
      scope: DeploymentScope
      /** 曾成功取得 meta，但最近一次更新失敗：meta 與同步狀態都是舊資料。 */
      metaStale: boolean
      metaError: ApiError | null
      /** 建置時釘選的部署位址（已確認與 meta 一致）；未釘選為 null，合約地址信任 meta。 */
      pinned: PinnedDeployment | null
    }

export interface MetaSnapshot {
  data: Meta | undefined
  error: ApiError | null
}

const sameAddress = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

/** meta 與釘選值的差異；空陣列代表完全一致。 */
export function pinnedDeploymentProblems(pin: PinnedDeployment, meta: Meta): string[] {
  const problems: string[] = []
  if (meta.chainId !== pin.chainId) problems.push(t("chainId（Gateway {0}，釘選 {1}）", meta.chainId, pin.chainId))
  const contracts = meta.deployment.contracts
  const pairs: [string, string | null, string][] = [
    ['Vault', contracts.vault, pin.vault],
    ['ExitManager', contracts.exitManager, pin.exitManager],
    ['Registry', contracts.registry, pin.registry],
    ['Dispute', contracts.dispute, pin.dispute],
  ]
  for (const [label, reported, pinned] of pairs) {
    if (!reported) problems.push(t("Gateway 沒有回報 {0} 位址（釘選 {1}）", label, pinned))
    else if (!sameAddress(reported, pinned)) problems.push(t("{0}（Gateway {1}，釘選 {2}）", label, reported, pinned))
  }
  return problems
}

/** 釘選值對應的合約清單（USDC 不釘選：一律以 Vault.getUSDCAddress 在鏈上讀取）。 */
export function pinnedContracts(pin: PinnedDeployment): MetaContracts {
  return { vault: pin.vault, usdc: null, registry: pin.registry, dispute: pin.dispute, exitManager: pin.exitManager }
}

export function deriveEnvironment(config: AppConfig, snapshot: MetaSnapshot): EnvironmentState {
  const errors = config.issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0 || config.apiBaseUrl === null || config.expectedChainId === null) {
    return { status: 'config-error', issues: errors }
  }
  const pin = config.deployment ?? null

  const meta = snapshot.data
  if (!meta) {
    if (!snapshot.error) return { status: 'loading' }
    if (pin) {
      return { status: 'offline', deployment: pin, scope: { chainId: pin.chainId, vault: pin.vault }, error: snapshot.error }
    }
    return { status: 'unavailable', error: snapshot.error }
  }

  if (meta.chainId !== config.expectedChainId) {
    return { status: 'chain-mismatch', expectedChainId: config.expectedChainId, gatewayChainId: meta.chainId, pinned: pin }
  }
  if (meta.caip2 !== `eip155:${meta.chainId}`) {
    return { status: 'invalid-meta', reason: t("Gateway 回報的 caip2（{0}）與 chainId（{1}）不一致", meta.caip2, meta.chainId), pinned: pin }
  }
  if (meta.usdcDecimals !== USDC_DECIMALS) {
    return {
      status: 'invalid-meta',
      reason: t("Gateway 回報 USDC 小數位為 {0}，前端只支援 {1} 位", meta.usdcDecimals, USDC_DECIMALS),
      pinned: pin,
    }
  }
  if (pin) {
    const problems = pinnedDeploymentProblems(pin, meta)
    if (problems.length > 0) return { status: 'deployment-mismatch', problems, pinned: pin }
  }

  return {
    status: 'ready',
    meta,
    scope: { chainId: meta.chainId, vault: meta.deployment.contracts.vault },
    metaStale: snapshot.error !== null,
    metaError: snapshot.error,
    pinned: pin,
  }
}

// ── 可用的功能 ──────────────────────────────────────────────────────────────

/** 直接呼叫合約、不需要 Gateway 的操作：Gateway 停機時仍以釘選位址與公開 RPC 運作。 */
export type OnChainFeature = 'exit' | 'withdraw-resume' | 'dispute' | 'self-settle'
/** 'gateway'：需要 Gateway 的 API 或簽名（簽發、出金申請、入金入帳同步、證據匯出等）。 */
export type Feature = OnChainFeature | 'gateway'

export interface ChainDeployment {
  chainId: number
  contracts: MetaContracts
  /** 鏈上讀取的快取範圍（chainId ＋ Vault） */
  scope: DeploymentScope
  /** 地址來自建置時的釘選（已與 meta 核對，或 Gateway 不可用時直接使用） */
  pinned: boolean
  /** Gateway 不可用（停機）或不可信（與釘選不符、內容無效）：只有鏈上操作可用 */
  offline: boolean
  /** offline 的原因；ready 時為 null */
  fallback: 'unreachable' | 'untrusted' | null
}

function pinnedDeployment(pin: PinnedDeployment, fallback: 'unreachable' | 'untrusted'): ChainDeployment {
  return {
    chainId: pin.chainId,
    contracts: pinnedContracts(pin),
    scope: { chainId: pin.chainId, vault: pin.vault },
    pinned: true,
    offline: true,
    fallback,
  }
}

/**
 * 目前可用於鏈上讀取與交易的部署：ready 時來自 meta；有釘選且 Gateway 停機、不符或內容無效時來自釘選值；其餘為 null。
 */
export function chainDeployment(env: EnvironmentState): ChainDeployment | null {
  switch (env.status) {
    case 'ready':
      return {
        chainId: env.meta.chainId,
        contracts: env.meta.deployment.contracts,
        scope: env.scope,
        pinned: env.pinned !== null,
        offline: false,
        fallback: null,
      }
    case 'offline':
      return pinnedDeployment(env.deployment, 'unreachable')
    case 'deployment-mismatch':
      return pinnedDeployment(env.pinned, 'untrusted')
    case 'chain-mismatch':
    case 'invalid-meta':
      return env.pinned ? pinnedDeployment(env.pinned, 'untrusted') : null
    default:
      return null
  }
}

export type FeatureAccess =
  | { ok: true; deployment: ChainDeployment }
  | { ok: false; reason: 'gateway-down' | 'deployment-mismatch' | 'not-ready'; message: string }

const OFFLINE_FEATURES: readonly Feature[] = ['exit', 'withdraw-resume', 'dispute', 'self-settle']

export const GATEWAY_DOWN_MESSAGE = 'Gateway 停機中，這項功能暫時無法使用。Exit、續送已保存的出金憑證、自行結算與爭議的鏈上操作仍可使用。'
export const DEPLOYMENT_MISMATCH_MESSAGE =
  'Gateway 回報的部署資訊與建置時釘選的不符，已停止需要 Gateway 的操作。Exit、續送已保存的出金憑證、自行結算與爭議的鏈上操作仍以釘選位址運作。'

/** 某項功能此刻能否使用，以及使用哪一組合約地址。 */
export function featureAccess(env: EnvironmentState, feature: Feature): FeatureAccess {
  const deployment = chainDeployment(env)
  if (!deployment) return { ok: false, reason: 'not-ready', message: t("等待 Gateway 的網路與部署資訊") }
  if (deployment.offline && !OFFLINE_FEATURES.includes(feature)) {
    return deployment.fallback === 'untrusted'
      ? { ok: false, reason: 'deployment-mismatch', message: t(DEPLOYMENT_MISMATCH_MESSAGE) }
      : { ok: false, reason: 'gateway-down', message: t(GATEWAY_DOWN_MESSAGE) }
  }
  return { ok: true, deployment }
}

/**
 * Gasless 與 Zap 使用的 DepositRouter（以及 Zap 報價的 QuoterV2）必須與釘選值相同（N-11）：
 * 只以 Router 自己回報的 vault()／usdc() 核對擋不住假 Router。沒有釘選時回傳空陣列（維持原行為並揭露）。
 */
export function routerPinProblems(pin: PinnedDeployment | null, reported: { router: string | null | undefined; quoter?: string | null }): string[] {
  if (!pin) return []
  const problems: string[] = []
  if (!pin.depositRouter) problems.push(t("建置時沒有釘選 DepositRouter，無法核對 Gateway 回報的 Router"))
  else if (!sameAddress(reported.router, pin.depositRouter)) problems.push(t("Gateway 回報的 DepositRouter 與建置時釘選的不同"))
  if (reported.quoter && pin.quoter && !sameAddress(reported.quoter, pin.quoter)) problems.push(t("Gateway 回報的 QuoterV2 與建置時釘選的不同"))
  return problems
}
