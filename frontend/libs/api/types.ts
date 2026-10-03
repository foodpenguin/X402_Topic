/**
 * Gateway v3 讀取 API 回應型別（TASK-FE-A3）。
 * 權威來源：Backend/docs/API_v3_Frontend_Contract.md。
 *
 * 慣例：
 * - `UsdcAmount`：USDC 最小單位（6 位小數）的十進位「字串」。計算只能用 BigInt，禁止 Number()/parseFloat。
 * - `null` 代表「未知／暫時無法取得」，不是 0；畫面不得把 null 顯示為 0。
 * - 時間格式不一致：`UnixSeconds` 為 Unix 秒（number），`IsoString` 為 ISO-8601 字串。
 */

export type UsdcAmount = string
export type UnixSeconds = number
export type IsoString = string
export type Address = string

/** 契約定義的四個值；其他字串視為未知狀態處理（不可當成 synced）。 */
export type IndexerStatus = 'synced' | 'lagging' | 'degraded' | 'unknown'

export interface MetaContracts {
  vault: Address
  usdc: Address | null
  registry: Address | null
  dispute: Address | null
  exitManager: Address | null
}

export interface MetaIndexer {
  status: IndexerStatus
  /** Gateway 回傳的原始 status 字串（未知值時用於顯示）。 */
  rawStatus: string
  reason: string | null
  finality: string | null
  /** RPC 不可用時為 null。 */
  headBlock: number | null
  safeBlock: number | null
  /** 已取回事件的最高區塊；不可與 appliedBlock 混用。 */
  scannedBlock: number | null
  /** 連續完整套用的最高區塊。 */
  appliedBlock: number | null
  lagBlocks: number | null
  gaps: { count: number; lowestBlock: number | null } | null
  updatedAt: IsoString | null
}

export interface Meta {
  protocolVersion: string | null
  chainId: number
  caip2: string
  deployment: {
    deployBlock: number | null
    contracts: MetaContracts
  }
  usdcDecimals: number
  /** 協議參數（秒或 bps）；本階段只顯示，不參與任何資金計算。 */
  params: Record<string, number>
  indexer: MetaIndexer
  serverTime: UnixSeconds | null
}

export interface AsOf {
  appliedBlock: number | null
  updatedAt: IsoString | null
}

export interface UserBalance {
  address: Address
  availableBalance: UsdcAmount
  lockedBalance: UsdcAmount
  spentUnposted: UsdcAmount | null
  withdrawPending: UsdcAmount | null
  bondHeld: UsdcAmount | null
  disputeReserved: UsdcAmount | null
  totalBalance: UsdcAmount | null
  /** Vault 鏈上餘額；RPC 不可用時為 null（不是 0）。 */
  onChainBalance: UsdcAmount | null
  /** 狀態為 LOCKED 的憑證數。 */
  activeMacaroons: number
  deficit: boolean | null
  asOf: AsOf | null
}

export interface Pagination {
  page: number
  pageSize: number
  totalItems: number
  totalPages: number
}

export interface ProviderSummary {
  address: Address
  /** 供應商自填，可能不是合法 URL；顯示前必須經 libs/format.ts 的 hostnameFromEndpoint。 */
  endpointUrl: string
  stakeAmount: UsdcAmount
  /** 已質押註冊且可接受新憑證；不代表服務健康或經人工審核。 */
  isActive: boolean
  tags: string[]
  supportedChains: number[]
  cooldownEnd: UnixSeconds | null
}

export interface ProviderList {
  data: ProviderSummary[]
  pagination: Pagination
}

export interface ProviderProfile extends ProviderSummary {
  registeredAt: UnixSeconds | null
  totalEarned: UsdcAmount | null
  activeDisputeCount: number | null
}

export interface ProviderBalance {
  address: Address
  /** 累計收益，含尚未上鏈部分；爭議退款後會扣減。 */
  totalEarned: UsdcAmount
  /** 已鏈下入帳、尚未上鏈的收益。 */
  pendingBalance: UsdcAmount | null
  availableBalance: UsdcAmount | null
  disputeReserved: UsdcAmount | null
  /**
   * 後端已扣除爭議保留額的可提領值。
   * `undefined` 代表後端沒有提供此欄位（舊版）；此時畫面只能標示「鏈上餘額」，不可自行推算可提領額。
   */
  withdrawableBalance: UsdcAmount | null | undefined
  /** Vault 鏈上餘額；RPC 不可用時為 null（不是 0）。 */
  onChainBalance: UsdcAmount | null
  awaitingSettlement: UsdcAmount | null
  nextBatchEta: UnixSeconds | null
  activeMacaroons: number
  isFrozen: boolean | null
  asOf: AsOf | null
}
