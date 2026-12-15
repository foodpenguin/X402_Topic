import { t } from '@/libs/i18n'
/**
 * 回應內容的執行期檢查。
 *
 * TypeScript 型別無法保證後端實際回傳的內容。這裡把關鍵欄位驗過一次，
 * 不符契約就拋 `invalid_response`，讓畫面顯示錯誤，而不是把 undefined 或浮點數當成金額顯示。
 *
 * 原則：
 * - 金額必須是十進位整數「字串」。number 一律拒絕（可能已經是失去精度的浮點數）。
 * - 契約允許為 null 的欄位：缺漏視為 null（未知），不補 0。
 * - 核心欄位缺漏或型別錯誤：整筆回應視為無效。
 */
import { ApiError } from './errors'
import type {
  AsOf,
  ChainTx,
  ChainTxList,
  IndexerStatus,
  MerchantProfile,
  Ticket,
  TicketList,
  Meta,
  MetaIndexer,
  Pagination,
  ProviderBalance,
  ProviderList,
  ProviderMerchantProfile,
  ProviderProfile,
  ProviderDelegation,
  ProviderSummary,
  UserBalance,
} from './types'

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
/** uint256 最多 78 位十進位數字；允許負號（帳本差異不可被截成 0 掩蓋）。 */
const AMOUNT_RE = /^-?\d{1,78}$/

export function isAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value)
}

export function isAmountString(value: unknown): value is string {
  return typeof value === 'string' && AMOUNT_RE.test(value)
}

function invalid(field: string, requestId: string | null): never {
  throw new ApiError({
    kind: 'invalid_response',
    requestId,
    message: t("Gateway 回應格式不符預期（欄位 {0}）", field),
  })
}

type Rec = Record<string, unknown>

function asRecord(value: unknown, field: string, requestId: string | null): Rec {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field, requestId)
  return value as Rec
}

function reqAmount(rec: Rec, key: string, requestId: string | null): string {
  const value = rec[key]
  if (!isAmountString(value)) invalid(key, requestId)
  return value as string
}

/** 缺漏或 null → null（未知）；有值但格式錯 → 無效回應。 */
function optAmount(rec: Rec, key: string, requestId: string | null): string | null {
  const value = rec[key]
  if (value === undefined || value === null) return null
  if (!isAmountString(value)) invalid(key, requestId)
  return value as string
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function reqCount(rec: Rec, key: string, requestId: string | null): number {
  const value = rec[key]
  if (!isCount(value)) invalid(key, requestId)
  return value as number
}

function optCount(rec: Rec, key: string, requestId: string | null): number | null {
  const value = rec[key]
  if (value === undefined || value === null) return null
  if (!isCount(value)) invalid(key, requestId)
  return value as number
}

function optString(rec: Rec, key: string): string | null {
  const value = rec[key]
  return typeof value === 'string' ? value : null
}

function optBoolean(rec: Rec, key: string): boolean | null {
  const value = rec[key]
  return typeof value === 'boolean' ? value : null
}

function optAddress(rec: Rec, key: string): string | null {
  const value = rec[key]
  return isAddress(value) ? value : null
}

function parseAsOf(value: unknown, requestId: string | null): AsOf | null {
  if (value === undefined || value === null) return null
  const rec = asRecord(value, 'asOf', requestId)
  return {
    appliedBlock: optCount(rec, 'appliedBlock', requestId),
    updatedAt: optString(rec, 'updatedAt'),
  }
}

const INDEXER_STATUSES: readonly IndexerStatus[] = ['synced', 'lagging', 'degraded', 'unknown']

function parseIndexer(value: unknown, requestId: string | null): MetaIndexer {
  const rec = asRecord(value, 'indexer', requestId)
  const rawStatus = typeof rec.status === 'string' ? rec.status : ''
  // 未知的 status 值一律降為 unknown，絕不當成 synced。
  const status = (INDEXER_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as IndexerStatus)
    : 'unknown'
  let gaps: MetaIndexer['gaps'] = null
  if (rec.gaps !== undefined && rec.gaps !== null) {
    const gapsRec = asRecord(rec.gaps, 'indexer.gaps', requestId)
    gaps = {
      count: reqCount(gapsRec, 'count', requestId),
      lowestBlock: optCount(gapsRec, 'lowestBlock', requestId),
    }
  }
  return {
    status,
    rawStatus,
    reason: optString(rec, 'reason'),
    finality: optString(rec, 'finality'),
    headBlock: optCount(rec, 'headBlock', requestId),
    safeBlock: optCount(rec, 'safeBlock', requestId),
    scannedBlock: optCount(rec, 'scannedBlock', requestId),
    appliedBlock: optCount(rec, 'appliedBlock', requestId),
    lagBlocks: optCount(rec, 'lagBlocks', requestId),
    gaps,
    updatedAt: optString(rec, 'updatedAt'),
  }
}

/** chainId 清單（多來源鏈版本的 /meta 欄位）；沒有或不是陣列時為 null，不合法的項目略過。 */
function chainIdList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((id): id is number => isCount(id) && id > 0)
}

/**
 * 某條來源鏈是否有這項周邊功能（免 gas 燒毀、跨鏈 Zap）。
 * 布林值為 false 時一律停用；有 chainId 清單時以清單為準；舊版 Gateway 沒有清單時，布林值只代表第一條來源鏈
 * （與舊版 Gateway 只有一條來源鏈的行為相同）。
 */
export function sourceFeatureEnabled(flag: boolean | undefined, chainIds: number[] | null | undefined, chainId: number, isFirstSource: boolean): boolean {
  if (flag !== true) return false
  if (Array.isArray(chainIds)) return chainIds.includes(chainId)
  return isFirstSource
}

export function parseMeta(body: unknown, requestId: string | null = null): Meta {
  const rec = asRecord(body, 'meta', requestId)
  const chainId = rec.chainId
  if (!isCount(chainId) || chainId === 0) invalid('chainId', requestId)
  if (typeof rec.caip2 !== 'string') invalid('caip2', requestId)
  const deployment = asRecord(rec.deployment, 'deployment', requestId)
  const contracts = asRecord(deployment.contracts, 'deployment.contracts', requestId)
  if (!isAddress(contracts.vault)) invalid('deployment.contracts.vault', requestId)
  if (typeof rec.usdcDecimals !== 'number' || !Number.isInteger(rec.usdcDecimals)) invalid('usdcDecimals', requestId)

  const params: Record<string, number> = {}
  if (rec.params !== null && typeof rec.params === 'object' && !Array.isArray(rec.params)) {
    for (const [key, value] of Object.entries(rec.params as Rec)) {
      if (typeof value === 'number' && Number.isFinite(value)) params[key] = value
    }
  }

  const paramsRec = rec.params !== null && typeof rec.params === 'object' ? (rec.params as Rec) : {}
  const minWithdraw = paramsRec.minWithdrawAmount
  const gasless = rec.gasless !== null && typeof rec.gasless === 'object' ? (rec.gasless as Rec) : null
  const zap = rec.zap !== null && typeof rec.zap === 'object' ? (rec.zap as Rec) : null
  const crosschain = rec.crosschain !== null && typeof rec.crosschain === 'object' ? (rec.crosschain as Rec) : null
  const governance = rec.governance !== null && typeof rec.governance === 'object' ? (rec.governance as Rec) : null

  return {
    protocolVersion: optString(rec, 'protocolVersion'),
    chainId: chainId as number,
    caip2: rec.caip2 as string,
    deployment: {
      deployBlock: optCount(deployment, 'deployBlock', requestId),
      contracts: {
        vault: contracts.vault as string,
        usdc: optAddress(contracts, 'usdc'),
        registry: optAddress(contracts, 'registry'),
        dispute: optAddress(contracts, 'dispute'),
        exitManager: optAddress(contracts, 'exitManager'),
      },
    },
    usdcDecimals: rec.usdcDecimals as number,
    params,
    minWithdrawAmount: isAmountString(minWithdraw) ? minWithdraw : null,
    features: {
      crosschain: crosschain ? crosschain.enabled === true : null,
      gasless: gasless
        ? {
            deposit: gasless.enabled === true && gasless.deposit === true,
            burn: gasless.enabled === true && gasless.burn === true,
            withdraw: gasless.enabled === true && gasless.withdraw === true,
            burnSourceChainIds: chainIdList(gasless.burnSourceChainIds),
          }
        : null,
      zap: zap ? { destination: zap.destination === true, source: zap.source === true, sourceChainIds: chainIdList(zap.sourceChainIds) } : null,
    },
    timelock: governance && typeof governance.timelock === 'boolean' ? governance.timelock : null,
    indexer: parseIndexer(rec.indexer, requestId),
    serverTime: optCount(rec, 'serverTime', requestId),
    fetchedAtMs: null,
  }
}

export function parseUserBalance(body: unknown, requestId: string | null = null): UserBalance {
  const rec = asRecord(body, 'balance', requestId)
  if (!isAddress(rec.address)) invalid('address', requestId)
  return {
    address: rec.address as string,
    availableBalance: reqAmount(rec, 'availableBalance', requestId),
    lockedBalance: reqAmount(rec, 'lockedBalance', requestId),
    spentUnposted: optAmount(rec, 'spentUnposted', requestId),
    withdrawPending: optAmount(rec, 'withdrawPending', requestId),
    bondHeld: optAmount(rec, 'bondHeld', requestId),
    disputeReserved: optAmount(rec, 'disputeReserved', requestId),
    totalBalance: optAmount(rec, 'totalBalance', requestId),
    onChainBalance: optAmount(rec, 'onChainBalance', requestId),
    activeMacaroons: reqCount(rec, 'activeMacaroons', requestId),
    deficit: optBoolean(rec, 'deficit'),
    asOf: parseAsOf(rec.asOf, requestId),
  }
}

export function parsePagination(value: unknown, requestId: string | null = null): Pagination {
  const rec = asRecord(value, 'pagination', requestId)
  return {
    page: reqCount(rec, 'page', requestId),
    pageSize: reqCount(rec, 'pageSize', requestId),
    totalItems: reqCount(rec, 'totalItems', requestId),
    totalPages: reqCount(rec, 'totalPages', requestId),
  }
}

/** `GET /user/{address}/macaroons`：本階段只需要分頁資訊中的總數。 */
export function parseMacaroonCount(body: unknown, requestId: string | null = null): number {
  const rec = asRecord(body, 'macaroons', requestId)
  if (!Array.isArray(rec.data)) invalid('data', requestId)
  return parsePagination(rec.pagination, requestId).totalItems
}

// ── 憑證清單與鏈上活動 ────────────────────────────────────────────────────────

const STATUS_RE = /^[A-Z_]{1,40}$/
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/

/** 狀態字串：只接受大寫英文與底線，其他內容（含缺漏）視為 UNKNOWN，畫面會顯示為「未知」。 */
function statusString(value: unknown): string {
  return typeof value === 'string' && STATUS_RE.test(value) ? value : 'UNKNOWN'
}

function optTxHash(rec: Rec, key: string): string | null {
  const value = rec[key]
  return typeof value === 'string' && TX_HASH_RE.test(value) ? value : null
}

function parseTicket(value: unknown, requestId: string | null): Ticket {
  const rec = asRecord(value, 'ticket', requestId)
  if (typeof rec.macaroonId !== 'string' || rec.macaroonId === '') invalid('ticket.macaroonId', requestId)
  if (!isAddress(rec.userAddress)) invalid('ticket.userAddress', requestId)
  if (!isAddress(rec.providerAddress)) invalid('ticket.providerAddress', requestId)
  return {
    macaroonId: rec.macaroonId as string,
    macaroonIdHash: typeof rec.macaroonIdHash === 'string' ? rec.macaroonIdHash : null,
    userAddress: rec.userAddress as string,
    providerAddress: rec.providerAddress as string,
    maxCapAmount: reqAmount(rec, 'maxCapAmount', requestId),
    actualAmount: optAmount(rec, 'actualAmount', requestId),
    refundedAmount: optAmount(rec, 'refundedAmount', requestId),
    feeAmount: optAmount(rec, 'feeAmount', requestId),
    status: statusString(rec.status),
    onChainStatus: statusString(rec.onChainStatus),
    onChainAmount: optAmount(rec, 'onChainAmount', requestId),
    onChainTxHash: optTxHash(rec, 'onChainTxHash'),
    legacy: rec.legacy === true,
    lastRejectReason: optString(rec, 'lastRejectReason'),
    conflict: rec.conflict === true,
    chainId: optCount(rec, 'chainId', requestId),
    expiresAt: optCount(rec, 'expiresAt', requestId),
    settleDeadline: optCount(rec, 'settleDeadline', requestId),
    settledAt: optCount(rec, 'settledAt', requestId),
    createdAt: optString(rec, 'createdAt'),
  }
}

/** `GET /user/{address}/macaroons`、`GET /provider/{address}/macaroons` */
export function parseTicketList(body: unknown, requestId: string | null = null): TicketList {
  const rec = asRecord(body, 'macaroons', requestId)
  if (!Array.isArray(rec.data)) invalid('data', requestId)
  return {
    data: (rec.data as unknown[]).map((item) => parseTicket(item, requestId)),
    pagination: parsePagination(rec.pagination, requestId),
  }
}

function parseChainTx(value: unknown, requestId: string | null): ChainTx {
  const rec = asRecord(value, 'transaction', requestId)
  if (typeof rec.id !== 'string' || rec.id === '') invalid('transaction.id', requestId)
  return {
    id: rec.id as string,
    txHash: optTxHash(rec, 'txHash'),
    chainId: optCount(rec, 'chainId', requestId),
    type: statusString(rec.type),
    status: statusString(rec.status),
    userAddress: optAddress(rec, 'userAddress'),
    providerAddress: optAddress(rec, 'providerAddress'),
    grossAmount: reqAmount(rec, 'grossAmount', requestId),
    netAmount: reqAmount(rec, 'netAmount', requestId),
    feeAmount: reqAmount(rec, 'feeAmount', requestId),
    blockNumber: optCount(rec, 'blockNumber', requestId),
    logIndex: optCount(rec, 'logIndex', requestId),
    createdAt: optString(rec, 'createdAt'),
  }
}

/** `GET /user/{address}/transactions` */
export function parseChainTxList(body: unknown, requestId: string | null = null): ChainTxList {
  const rec = asRecord(body, 'transactions', requestId)
  if (!Array.isArray(rec.data)) invalid('data', requestId)
  return {
    data: (rec.data as unknown[]).map((item) => parseChainTx(item, requestId)),
    pagination: parsePagination(rec.pagination, requestId),
  }
}

const ENDPOINT_MAX_LENGTH = 2048

/**
 * 商家資料：沒有（null、缺漏）或格式不符都回 null，畫面顯示「資料未填」。
 * 這是供應商自填的選用資料，不是核心欄位：一筆壞資料不能讓整份供應商清單失效。
 * 文字只檢查型別，不修改內容；內容規則由 Gateway 在收件時驗證，顯示端一律當成純文字。
 */
export function parseMerchantProfile(value: unknown): MerchantProfile | null {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Rec
  const { name, description, refPrice, version, issuedAt } = rec
  if (typeof name !== 'string' || name === '') return null
  if (typeof description !== 'string' || description === '') return null
  if (!isAmountString(refPrice) || refPrice.startsWith('-')) return null
  if (!isCount(version) || version < 1) return null
  if (!isCount(issuedAt)) return null
  const priceNote = rec.priceNote === undefined || rec.priceNote === null ? '' : rec.priceNote
  const website = rec.website === undefined || rec.website === null ? '' : rec.website
  if (typeof priceNote !== 'string' || typeof website !== 'string') return null
  return {
    name,
    description,
    refPrice,
    priceNote,
    website,
    version,
    issuedAt,
    signature: typeof rec.signature === 'string' && /^0x([0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(rec.signature) ? rec.signature : null,
  }
}

/**
 * `GET /providers/{address}/profile`：`profile` 為 null 或缺漏代表沒有資料；有值卻不合格式就是無效回應。
 * 這裡不能像清單那樣把壞資料當成「沒有」：簽名版本是現行版本加 1，把有資料誤判成沒有會簽出必定被拒絕的版本。
 */
export function parseProviderMerchantProfile(body: unknown, requestId: string | null = null): ProviderMerchantProfile {
  const rec = asRecord(body, 'profile', requestId)
  if (!isAddress(rec.address)) invalid('address', requestId)
  if (rec.profile === undefined || rec.profile === null) return { address: rec.address as string, profile: null }
  const profile = parseMerchantProfile(rec.profile)
  if (profile === null) invalid('profile', requestId)
  return { address: rec.address as string, profile }
}

const UNKNOWN_DELEGATION: ProviderDelegation = { status: 'unknown', declared: null, checkedAt: null, lastDelegatedPaymentAt: null }

/**
 * 是否接受支出委託：只作顯示的選用欄位。缺漏（舊版 Gateway）或格式不符一律當成 unknown，不讓整份清單失效。
 */
export function parseProviderDelegation(value: unknown): ProviderDelegation {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return UNKNOWN_DELEGATION
  const rec = value as Rec
  const status = rec.status
  if (status !== 'supported' && status !== 'unsupported' && status !== 'unknown') return UNKNOWN_DELEGATION
  const time = (v: unknown) => (isCount(v) ? v : null)
  return {
    status,
    declared: typeof rec.declared === 'boolean' ? rec.declared : null,
    checkedAt: time(rec.checkedAt),
    lastDelegatedPaymentAt: time(rec.lastDelegatedPaymentAt),
  }
}

function parseProviderSummary(value: unknown, requestId: string | null): ProviderSummary {
  const rec = asRecord(value, 'provider', requestId)
  if (!isAddress(rec.address)) invalid('provider.address', requestId)
  if (typeof rec.isActive !== 'boolean') invalid('provider.isActive', requestId)
  // endpointUrl 由供應商自填：不要求是合法 URL，只限制長度；是否可顯示由 format 層判斷。
  const endpointUrl = typeof rec.endpointUrl === 'string' ? rec.endpointUrl.slice(0, ENDPOINT_MAX_LENGTH) : ''
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '')
    : []
  const supportedChains = Array.isArray(rec.supportedChains)
    ? rec.supportedChains.filter((id): id is number => isCount(id) && id > 0)
    : []
  return {
    address: rec.address as string,
    endpointUrl,
    pubKey: typeof rec.pubKey === 'string' && /^0x[0-9a-fA-F]+$/.test(rec.pubKey) ? rec.pubKey : null,
    stakeAmount: reqAmount(rec, 'stakeAmount', requestId),
    isActive: rec.isActive as boolean,
    tags,
    supportedChains,
    cooldownEnd: optCount(rec, 'cooldownEnd', requestId),
    profile: parseMerchantProfile(rec.profile),
    delegation: parseProviderDelegation(rec.delegation),
  }
}

export function parseProviderList(body: unknown, requestId: string | null = null): ProviderList {
  const rec = asRecord(body, 'providers', requestId)
  if (!Array.isArray(rec.data)) invalid('data', requestId)
  return {
    data: (rec.data as unknown[]).map((item) => parseProviderSummary(item, requestId)),
    pagination: parsePagination(rec.pagination, requestId),
  }
}

export function parseProviderProfile(body: unknown, requestId: string | null = null): ProviderProfile {
  const rec = asRecord(body, 'provider', requestId)
  return {
    ...parseProviderSummary(rec, requestId),
    registeredAt: optCount(rec, 'registeredAt', requestId),
    totalEarned: optAmount(rec, 'totalEarned', requestId),
    activeDisputeCount: optCount(rec, 'activeDisputeCount', requestId),
  }
}

export function parseProviderBalance(body: unknown, requestId: string | null = null): ProviderBalance {
  const rec = asRecord(body, 'providerBalance', requestId)
  if (!isAddress(rec.address)) invalid('address', requestId)
  return {
    address: rec.address as string,
    totalEarned: reqAmount(rec, 'totalEarned', requestId),
    pendingBalance: optAmount(rec, 'pendingBalance', requestId),
    availableBalance: optAmount(rec, 'availableBalance', requestId),
    disputeReserved: optAmount(rec, 'disputeReserved', requestId),
    // 區分「後端沒有這個欄位」（undefined）與「後端回報未知」（null）。
    withdrawableBalance:
      rec.withdrawableBalance === undefined ? undefined : optAmount(rec, 'withdrawableBalance', requestId),
    onChainBalance: optAmount(rec, 'onChainBalance', requestId),
    awaitingSettlement: optAmount(rec, 'awaitingSettlement', requestId),
    nextBatchEta: optCount(rec, 'nextBatchEta', requestId),
    activeMacaroons: reqCount(rec, 'activeMacaroons', requestId),
    isFrozen: optBoolean(rec, 'isFrozen'),
    asOf: parseAsOf(rec.asOf, requestId),
  }
}

/** 給其他端點模組（libs/api/funds.ts）共用的檢查函式；規則同上。 */
export const check = {
  invalid,
  asRecord,
  reqAmount,
  optAmount,
  reqCount,
  optCount,
  optString,
  optBoolean,
  optAddress,
  statusString,
  optTxHash,
  parseTicket,
}
