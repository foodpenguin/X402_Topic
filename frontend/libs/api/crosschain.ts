import { t } from '@/libs/i18n'
/**
 * 跨鏈入金的 Gateway 端點與回應檢查（規格 v3 §12；Backend/docs/Gateway_interface.yaml 的 /crosschain/*）。
 *
 * 這些端點不經手資金、不要求簽名。唯一的 POST 只送出來源鏈的交易雜湊；
 * 入金的受益人與金額由 Gateway 自己向來源鏈取得，不採信請求內容。
 * 回應檢查的原則與 validate.ts 相同：金額必須是十進位整數字串；不認得的 phase 視為尚未完成。
 */
import { apiGet, apiPost, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import type {
  CrossChainConfig,
  CrossChainDeposit,
  CrossChainDepositList,
  CrossChainMode,
  CrossChainPhase,
  CrossChainQuote,
  CrossChainRegisterResult,
  CrossChainSource,
  CrossChainSourceStatus,
} from './types'
import { isAddress, isAmountString, parsePagination } from './validate'

type FetchOptions = Omit<ApiGetOptions, 'query' | 'jsonBody'>
type Rec = Record<string, unknown>

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PHASES: readonly CrossChainPhase[] = [
  'SOURCE_PENDING',
  'SOURCE_CONFIRMED',
  'CREDITED_ON_CHAIN',
  'CREDITED',
  'COMPLETED',
  'REORGED',
  'UNSUPPORTED',
  'NEEDS_ATTENTION',
]

function invalid(field: string, requestId: string | null): never {
  throw new ApiError({ kind: 'invalid_response', requestId, message: t("Gateway 回應格式不符預期（欄位 {0}）", field) })
}

function rec(value: unknown, field: string, requestId: string | null): Rec {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field, requestId)
  return value as Rec
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const amountOrNull = (v: unknown, field: string, requestId: string | null): string | null => {
  if (v === undefined || v === null) return null
  if (!isAmountString(v)) invalid(field, requestId)
  return v as string
}
const reqAmount = (v: unknown, field: string, requestId: string | null): string => {
  if (!isAmountString(v)) invalid(field, requestId)
  return v as string
}
const reqAddress = (v: unknown, field: string, requestId: string | null): string => {
  if (!isAddress(v)) invalid(field, requestId)
  return v as string
}

const SOURCE_STATUSES: readonly CrossChainSourceStatus[] = ['ok', 'unverified', 'disabled']

/**
 * 多來源鏈版本新增的每條來源鏈欄位（available、status、reason、sourceRouter、cctpFees）。
 * 舊版 Gateway 沒有這些欄位時一律為 null；有欄位但格式不對時視為回應無效（不能把壞掉的狀態當成可用）。
 */
function parseSourceStatus(
  s: Rec,
  i: number,
  requestId: string | null
): Pick<CrossChainSource, 'available' | 'status' | 'reason' | 'sourceRouter' | 'cctpFees'> {
  let status: CrossChainSourceStatus | null = null
  if (s.status !== undefined && s.status !== null) {
    if (typeof s.status !== 'string') invalid(`sources[${i}].status`, requestId)
    // 不認得的狀態不可被當成可用
    status = (SOURCE_STATUSES as readonly string[]).includes(s.status as string) ? (s.status as CrossChainSourceStatus) : 'unverified'
  }
  const sourceRouter = s.sourceRouter === undefined || s.sourceRouter === null ? null : reqAddress(s.sourceRouter, `sources[${i}].sourceRouter`, requestId)
  let cctpFees: CrossChainSource['cctpFees'] = null
  if (s.cctpFees !== undefined && s.cctpFees !== null) {
    const f = rec(s.cctpFees, `sources[${i}].cctpFees`, requestId)
    cctpFees = { fastFeeBps: num(f.fastFeeBps), standardFeeBps: num(f.standardFeeBps), source: str(f.source) }
  }
  return {
    available: typeof s.available === 'boolean' ? s.available : null,
    status,
    reason: str(s.reason),
    sourceRouter,
    cctpFees,
  }
}

export function parseCrossChainConfig(body: unknown, requestId: string | null = null): CrossChainConfig {
  const r = rec(body, 'crosschain', requestId)
  if (r.enabled !== true) return { enabled: false }
  const destination = rec(r.destination, 'destination', requestId)
  if (count(destination.chainId) === null) invalid('destination.chainId', requestId)
  if (count(destination.domain) === null) invalid('destination.domain', requestId)
  if (!Array.isArray(r.sources)) invalid('sources', requestId)
  const sources: CrossChainSource[] = (r.sources as unknown[]).map((item, i) => {
    const s = rec(item, `sources[${i}]`, requestId)
    if (count(s.chainId) === null || count(s.domain) === null) invalid(`sources[${i}].chainId`, requestId)
    return {
      chainId: s.chainId as number,
      name: str(s.name) ?? `chainId ${s.chainId as number}`,
      domain: s.domain as number,
      usdc: reqAddress(s.usdc, `sources[${i}].usdc`, requestId),
      tokenMessenger: reqAddress(s.tokenMessenger, `sources[${i}].tokenMessenger`, requestId),
      confirmations: count(s.confirmations) ?? 0,
      explorerUrl: str(s.explorerUrl),
      ...parseSourceStatus(s, i, requestId),
    }
  })
  const fees = rec(r.fees ?? {}, 'fees', requestId)
  const solver = rec(r.solver ?? {}, 'solver', requestId)
  return {
    enabled: true,
    destination: {
      chainId: destination.chainId as number,
      domain: destination.domain as number,
      solver: reqAddress(destination.solver, 'destination.solver', requestId),
      vault: reqAddress(destination.vault, 'destination.vault', requestId),
      usdc: reqAddress(destination.usdc, 'destination.usdc', requestId),
    },
    sources,
    fees: {
      platformFeeBps: count(fees.platformFeeBps),
      solverSpreadBps: count(fees.solverSpreadBps),
      cctpFastFeeBps: num(fees.cctpFastFeeBps),
      cctpStandardFeeBps: num(fees.cctpStandardFeeBps),
      cctpFeeSource: str(fees.cctpFeeSource),
    },
    solver: {
      available: solver.available === true,
      reason: str(solver.reason),
      address: isAddress(solver.address) ? (solver.address as string) : null,
      liquidity: amountOrNull(solver.liquidity, 'solver.liquidity', requestId),
      minAmount: amountOrNull(solver.minAmount, 'solver.minAmount', requestId),
      maxAmount: amountOrNull(solver.maxAmount, 'solver.maxAmount', requestId),
    },
    attestationApi: str(r.attestationApi),
    mockCctp: r.mockCctp === true,
  }
}

export function parseCrossChainQuote(body: unknown, requestId: string | null = null): CrossChainQuote {
  const r = rec(body, 'quote', requestId)
  const fronted = rec(r.fronted, 'fronted', requestId)
  const direct = rec(r.direct, 'direct', requestId)
  if (r.mode !== 'solver' && r.mode !== 'fast') invalid('mode', requestId)
  const threshold = count(r.minFinalityThreshold)
  if (threshold === null) invalid('minFinalityThreshold', requestId)
  return {
    sourceChainId: count(r.sourceChainId),
    amount: reqAmount(r.amount, 'amount', requestId),
    mode: r.mode as CrossChainMode,
    minFinalityThreshold: threshold as number,
    maxFee: reqAmount(r.maxFee, 'maxFee', requestId),
    fronted: {
      available: fronted.available === true,
      reason: str(fronted.reason),
      userAmount: amountOrNull(fronted.userAmount, 'fronted.userAmount', requestId),
      platformFee: reqAmount(fronted.platformFee, 'fronted.platformFee', requestId),
      solverSpread: amountOrNull(fronted.solverSpread, 'fronted.solverSpread', requestId),
      estimatedSeconds: count(fronted.estimatedSeconds),
    },
    direct: {
      userAmount: reqAmount(direct.userAmount, 'direct.userAmount', requestId),
      platformFee: reqAmount(direct.platformFee, 'direct.platformFee', requestId),
      cctpMaxFee: reqAmount(direct.cctpMaxFee, 'direct.cctpMaxFee', requestId),
      estimatedSeconds: count(direct.estimatedSeconds),
    },
  }
}

export function parseCrossChainDeposit(body: unknown, requestId: string | null = null): CrossChainDeposit {
  const r = rec(body, 'deposit', requestId)
  if (typeof r.id !== 'string' || !UUID_RE.test(r.id)) invalid('id', requestId)
  const source = rec(r.source, 'source', requestId)
  const fronting = rec(r.fronting, 'fronting', requestId)
  const attestation = rec(r.attestation, 'attestation', requestId)
  const settlement = rec(r.settlement, 'settlement', requestId)
  const credit = rec(r.credit, 'credit', requestId)
  if (count(source.chainId) === null) invalid('source.chainId', requestId)
  if (typeof source.txHash !== 'string' || !TX_HASH_RE.test(source.txHash)) invalid('source.txHash', requestId)
  // 不認得的 phase 不可被當成已完成
  const phase = (PHASES as readonly string[]).includes(String(r.phase)) ? (r.phase as CrossChainPhase) : 'UNKNOWN'
  const outcome = settlement.outcome
  return {
    id: r.id as string,
    phase,
    path: r.path === 'SOLVER' || r.path === 'DIRECT' ? r.path : null,
    depositor: reqAddress(r.depositor, 'depositor', requestId),
    beneficiary: reqAddress(r.beneficiary, 'beneficiary', requestId),
    amount: reqAmount(r.amount, 'amount', requestId),
    maxFee: reqAmount(r.maxFee, 'maxFee', requestId),
    source: {
      chainId: source.chainId as number,
      txHash: source.txHash as string,
      confirmations: count(source.confirmations),
      requiredConfirmations: count(source.requiredConfirmations),
      timestamp: count(source.timestamp),
    },
    fronting: {
      eligible: fronting.eligible === true,
      ineligibleReason: str(fronting.ineligibleReason),
      skipReason: str(fronting.skipReason),
      fronted: fronting.fronted === true,
      solver: isAddress(fronting.solver) ? (fronting.solver as string) : null,
      txHash: str(fronting.txHash),
      at: count(fronting.at),
    },
    attestation: {
      ready: attestation.ready === true,
      message: str(attestation.message),
      attestation: str(attestation.attestation),
    },
    settlement: {
      received: settlement.received === true,
      outcome: outcome === 'REIMBURSED' || outcome === 'DIRECT' || outcome === 'EXTERNAL' ? outcome : null,
      txHash: str(settlement.txHash),
      at: count(settlement.at),
    },
    credit: {
      userAmount: amountOrNull(credit.userAmount, 'credit.userAmount', requestId),
      platformFee: amountOrNull(credit.platformFee, 'credit.platformFee', requestId),
      solverSpread: amountOrNull(credit.solverSpread, 'credit.solverSpread', requestId),
      cctpFee: amountOrNull(credit.cctpFee, 'credit.cctpFee', requestId),
      txHash: str(credit.txHash),
      onChain: credit.onChain === true,
      ledgerApplied: credit.ledgerApplied === true,
    },
    createdAt: count(r.createdAt),
  }
}

function parseDeposits(value: unknown, requestId: string | null): CrossChainDeposit[] {
  if (!Array.isArray(value)) invalid('data', requestId)
  return (value as unknown[]).map((item) => parseCrossChainDeposit(item, requestId))
}

export async function fetchCrossChainConfig(options: FetchOptions = {}): Promise<CrossChainConfig> {
  const { body, requestId } = await apiGet('/crosschain/config', options)
  return parseCrossChainConfig(body, requestId)
}

/**
 * `GET /crosschain/quote`。sourceChainId 是所選的來源鏈（多條來源鏈時 Gateway 要求必填；只有一條時可省略）。
 * 回應的 sourceChainId 與請求不同時視為回應無效：報價的 Circle 費率依來源 domain 而不同，不能拿 A 鏈的報價去 B 鏈燒毀。
 */
export async function fetchCrossChainQuote(
  amount: string,
  mode: CrossChainMode,
  options: FetchOptions & { sourceChainId?: number | null } = {}
): Promise<CrossChainQuote> {
  if (!/^[1-9]\d{0,20}$/.test(amount)) throw new ApiError({ kind: 'config', message: t("金額格式錯誤，請求未送出") })
  const { sourceChainId, ...rest } = options
  const query: Record<string, string | number> = { amount, mode }
  if (typeof sourceChainId === 'number') query.sourceChainId = sourceChainId
  const { body, requestId } = await apiGet('/crosschain/quote', { ...rest, query })
  const quote = parseCrossChainQuote(body, requestId)
  if (typeof sourceChainId === 'number' && quote.sourceChainId !== null && quote.sourceChainId !== sourceChainId) invalid('sourceChainId', requestId)
  return quote
}

export async function registerCrossChainDeposit(
  sourceChainId: number,
  txHash: string,
  options: FetchOptions = {}
): Promise<CrossChainRegisterResult> {
  if (!TX_HASH_RE.test(txHash)) throw new ApiError({ kind: 'config', message: t("交易雜湊格式錯誤，請求未送出") })
  const { body, requestId } = await apiPost('/crosschain/deposits', { sourceChainId, txHash }, options)
  const r = rec(body, 'register', requestId)
  return { found: r.found === true, deposits: parseDeposits(r.data, requestId) }
}

export async function fetchCrossChainDeposit(id: string, options: FetchOptions = {}): Promise<CrossChainDeposit> {
  if (!UUID_RE.test(id)) throw new ApiError({ kind: 'config', message: t("入金編號格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/crosschain/deposits/${id}`, options)
  return parseCrossChainDeposit(body, requestId)
}

export async function fetchCrossChainDeposits(
  address: string,
  page: number,
  pageSize: number,
  options: FetchOptions = {}
): Promise<CrossChainDepositList> {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/user/${address}/crosschain/deposits`, { ...options, query: { page, pageSize } })
  const r = rec(body, 'deposits', requestId)
  return { data: parseDeposits(r.data, requestId), pagination: parsePagination(r.pagination, requestId) }
}
