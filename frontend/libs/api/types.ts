/**
 * Gateway v3 讀取 API 回應型別。
 * 權威來源：Backend/docs/Gateway_interface.yaml。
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
  /** 最低出金金額（USDC 最小單位）；未提供為 null */
  minWithdrawAmount: UsdcAmount | null
  /** 此部署啟用的周邊功能；未提供為 null（未知，不當成停用或啟用） */
  features: {
    crosschain: boolean | null
    /** burnSourceChainIds：有免 gas 燒毀的來源鏈；舊版 Gateway 沒有這個欄位時為 null（只知道 burn 的布林值） */
    gasless: { deposit: boolean; burn: boolean; withdraw: boolean; burnSourceChainIds: number[] | null } | null
    /** sourceChainIds：有跨鏈 Zap 的來源鏈；舊版 Gateway 沒有時為 null */
    zap: { destination: boolean; source: boolean; sourceChainIds: number[] | null } | null
  }
  /** 已揭露的治理假設：測試網沒有 timelock */
  timelock: boolean | null
  indexer: MetaIndexer
  serverTime: UnixSeconds | null
  /**
   * 瀏覽器取得這份 meta 的時間（毫秒，請求送出與收到回應的中點）；與 serverTime 一起校正本機時鐘。
   * 由 fetchMeta 填入；直接以 parseMeta 解析時為 null。
   */
  fetchedAtMs: number | null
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

/**
 * 供應商簽名的商家資料（現行版本）。文字是供應商自己寫的不可信資料：只能當成純文字顯示，
 * 官網網址要先經 libs/provider-profile.ts 的 safeWebsite 才能做成連結。
 * `refPrice` 只供參考，實際收費以供應商的 402 回應為準。
 */
export interface MerchantProfile {
  name: string
  description: string
  /** 每次呼叫的參考單價（USDC 最小單位） */
  refPrice: UsdcAmount
  priceNote: string
  /** 空字串，或 https:// 開頭的網址 */
  website: string
  version: number
  issuedAt: UnixSeconds
  /** 供應商的 EIP-712 簽名；列表不含，`GET /providers/{address}` 才有 */
  signature: string | null
}

export interface ProviderSummary {
  address: Address
  /** 供應商自填，可能不是合法 URL；顯示前必須經 libs/format.ts 的 hostnameFromEndpoint。 */
  endpointUrl: string
  /** 供應商登記的 X25519 公鑰（端對端加密用，選填）；未登記為 null */
  pubKey: string | null
  stakeAmount: UsdcAmount
  /** 已質押註冊且可接受新憑證；不代表服務健康或經人工審核。 */
  isActive: boolean
  tags: string[]
  supportedChains: number[]
  cooldownEnd: UnixSeconds | null
  /** 沒有商家資料（或格式不符）為 null，畫面顯示「資料未填」 */
  profile: MerchantProfile | null
  /** 是否接受委託憑證（自主付款的前提）；只作顯示，實際以供應商的 402 回應為準 */
  delegation: ProviderDelegation
}

/**
 * Gateway 的判定：付款設定（{endpointUrl}/.well-known/settle402）有宣告為 supported、明確沒有宣告為 unsupported；
 * 讀不到付款設定時，曾以委託憑證收過款為 supported，否則 unknown。舊版 Gateway 沒有這個欄位時一律 unknown。
 */
export interface ProviderDelegation {
  status: 'supported' | 'unsupported' | 'unknown'
  /** 最近一次讀到的付款設定是否宣告；讀不到或沒讀過為 null */
  declared: boolean | null
  checkedAt: UnixSeconds | null
  /** 最近一次以委託憑證結算的時間 */
  lastDelegatedPaymentAt: UnixSeconds | null
}

export interface ProviderList {
  data: ProviderSummary[]
  pagination: Pagination
}

/** `GET /providers/{address}/profile`：沒有商家資料時 `profile` 為 null（不是 404） */
export interface ProviderMerchantProfile {
  address: Address
  profile: MerchantProfile | null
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

// ── 憑證與鏈上活動（GET /user/{addr}/macaroons、/provider/{addr}/macaroons、/user/{addr}/transactions）──

/** 憑證狀態（規格 v3 §8）。後端可能新增值，畫面須容許未知字串。 */
export type TicketStatus = 'LOCKED' | 'SETTLED' | 'EXPIRED' | 'VOID' | 'DISPUTED' | (string & {})
/** 上鏈狀態（規格 v3 §8）。 */
export type OnChainStatus = 'NONE' | 'QUEUED' | 'SENDING' | 'POSTED' | 'VOID' | (string & {})

export interface Ticket {
  /** Gateway 的 UUID（PG 主鍵） */
  macaroonId: string
  /** 鏈上使用的 bytes32 */
  macaroonIdHash: string | null
  userAddress: Address
  providerAddress: Address
  maxCapAmount: UsdcAmount
  /** 供應商回報的實際用量；尚未回報為 null（未知，不是 0） */
  actualAmount: UsdcAmount | null
  refundedAmount: UsdcAmount | null
  feeAmount: UsdcAmount | null
  status: TicketStatus
  onChainStatus: OnChainStatus
  onChainAmount: UsdcAmount | null
  onChainTxHash: string | null
  /** 舊部署遺留的憑證（v3 不處理） */
  legacy: boolean
  lastRejectReason: string | null
  /** 鏈上金額與 Gateway 接受的金額不同（供應商雙簽） */
  conflict: boolean
  chainId: number | null
  expiresAt: UnixSeconds | null
  /** 此時間之後不能再結算 */
  settleDeadline: UnixSeconds | null
  settledAt: UnixSeconds | null
  createdAt: IsoString | null
}

export interface TicketList {
  data: Ticket[]
  pagination: Pagination
}

/** 鏈上交易類型（由 Indexer 鏡像 Vault／ExitManager 事件）。 */
export type ChainTxType =
  | 'DEPOSIT'
  | 'SETTLEMENT_ITEM'
  | 'USER_WITHDRAW'
  | 'PROVIDER_WITHDRAW'
  | 'EXIT'
  | (string & {})

export interface ChainTx {
  id: string
  txHash: string | null
  chainId: number | null
  type: ChainTxType
  status: string
  userAddress: Address | null
  providerAddress: Address | null
  grossAmount: UsdcAmount
  netAmount: UsdcAmount
  feeAmount: UsdcAmount
  blockNumber: number | null
  logIndex: number | null
  createdAt: IsoString | null
}

export interface ChainTxList {
  data: ChainTx[]
  pagination: Pagination
}

// ── 跨鏈入金（規格 v3 §12）────────────────────────────────────────────────────

export interface CrossChainSource {
  chainId: number
  name: string
  /** CCTP domain */
  domain: number
  usdc: Address
  tokenMessenger: Address
  /** Solver 墊付前要求的來源鏈確認數 */
  confirmations: number
  explorerUrl: string | null
  /**
   * 以下為多來源鏈版本新增的欄位；舊版 Gateway 沒有時為 null（視為可用、沒有 SourceRouter 資訊、費率用頂層 fees）。
   * available＝false 或 status 不是 ok 時，這條來源鏈不可用（RPC 尚未通過啟動核對或已停用），reason 為原因。
   */
  available: boolean | null
  status: CrossChainSourceStatus | null
  reason: string | null
  /** 這條來源鏈的 SourceRouter；Gateway 沒有設定時為 null */
  sourceRouter: Address | null
  /** Circle 費率依來源 domain 而不同 */
  cctpFees: { fastFeeBps: number | null; standardFeeBps: number | null; source: string | null } | null
}

/** ok：可用；unverified：RPC 尚未通過啟動核對；disabled：已停用。不認得的值以 'unverified' 處理（不可用） */
export type CrossChainSourceStatus = 'ok' | 'unverified' | 'disabled'

export interface CrossChainSolverStatus {
  available: boolean
  reason: string | null
  address: Address | null
  liquidity: UsdcAmount | null
  minAmount: UsdcAmount | null
  maxAmount: UsdcAmount | null
}

export type CrossChainConfig =
  | { enabled: false }
  | {
      enabled: true
      destination: {
        chainId: number
        domain: number
        solver: Address
        vault: Address
        usdc: Address
      }
      sources: CrossChainSource[]
      fees: {
        /** RPC 不可用時為 null */
        platformFeeBps: number | null
        solverSpreadBps: number | null
        cctpFastFeeBps: number | null
        cctpStandardFeeBps: number | null
        /** circle：向 Circle 查得；fallback：查不到，使用 Gateway 設定的預設值 */
        cctpFeeSource: string | null
      }
      solver: CrossChainSolverStatus
      attestationApi: string | null
      mockCctp: boolean
    }

export type CrossChainMode = 'solver' | 'fast'

export interface CrossChainQuote {
  /** 報價所屬的來源鏈；舊版 Gateway 沒有回傳時為 null */
  sourceChainId: number | null
  amount: UsdcAmount
  mode: CrossChainMode
  minFinalityThreshold: number
  maxFee: UsdcAmount
  fronted: {
    available: boolean
    reason: string | null
    userAmount: UsdcAmount | null
    platformFee: UsdcAmount
    solverSpread: UsdcAmount | null
    estimatedSeconds: number | null
  }
  direct: {
    userAmount: UsdcAmount
    platformFee: UsdcAmount
    cctpMaxFee: UsdcAmount
    estimatedSeconds: number | null
  }
}

export type CrossChainPhase =
  | 'SOURCE_PENDING'
  | 'SOURCE_CONFIRMED'
  | 'CREDITED_ON_CHAIN'
  | 'CREDITED'
  | 'COMPLETED'
  | 'REORGED'
  | 'UNSUPPORTED'
  | 'NEEDS_ATTENTION'
  /** Gateway 回傳了前端不認得的值；一律當成「尚未完成」處理 */
  | 'UNKNOWN'

export interface CrossChainDeposit {
  id: string
  phase: CrossChainPhase
  path: 'SOLVER' | 'DIRECT' | null
  depositor: Address
  beneficiary: Address
  amount: UsdcAmount
  maxFee: UsdcAmount
  source: {
    chainId: number
    txHash: string
    confirmations: number | null
    requiredConfirmations: number | null
    timestamp: UnixSeconds | null
  }
  fronting: {
    eligible: boolean
    ineligibleReason: string | null
    skipReason: string | null
    fronted: boolean
    solver: Address | null
    txHash: string | null
    at: UnixSeconds | null
  }
  attestation: {
    ready: boolean
    /** 只在單筆查詢與登記的回應中出現 */
    message: string | null
    attestation: string | null
  }
  settlement: {
    /** CCTP 訊息已在目標鏈被接收 */
    received: boolean
    outcome: 'REIMBURSED' | 'DIRECT' | 'EXTERNAL' | null
    txHash: string | null
    at: UnixSeconds | null
  }
  credit: {
    userAmount: UsdcAmount | null
    platformFee: UsdcAmount | null
    solverSpread: UsdcAmount | null
    cctpFee: UsdcAmount | null
    txHash: string | null
    /** Vault 已在目標鏈入帳 */
    onChain: boolean
    /** Gateway 帳本已反映；為 true 後這筆餘額才能用於取得憑證 */
    ledgerApplied: boolean
  }
  createdAt: UnixSeconds | null
}

export interface CrossChainRegisterResult {
  /** false：來源鏈 RPC 尚未看到這筆交易，稍後重試 */
  found: boolean
  deposits: CrossChainDeposit[]
}

export interface CrossChainDepositList {
  data: CrossChainDeposit[]
  pagination: Pagination
}
