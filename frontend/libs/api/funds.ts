import { t } from '@/libs/i18n'
/**
 * 資金操作與爭議相關的 Gateway 端點：出金、Exit、爭議、結算狀態、結算證據、Gasless、Zap。
 * 路徑與欄位以 Backend/src/api/routes/index.js 為準（規格 v3 §4、§6、§13、§14）。
 *
 * 原則同 validate.ts：金額必須是整數字串；可為 null 的欄位缺漏時為 null（未知），不補 0；
 * 核心欄位不符時整筆回應視為無效。簽名一律由使用者錢包產生，這裡只負責傳送。
 */
import { apiGet, apiPost, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import { MAX_PAGE_SIZE } from './endpoints'
import type { Address, Pagination, Ticket, UnixSeconds, UsdcAmount } from './types'
import { check, isAddress, isAmountString, parsePagination } from './validate'

type FetchOptions = Omit<ApiGetOptions, 'query'>
type Rec = Record<string, unknown>

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const SIG_RE = /^0x[0-9a-fA-F]{130}$/

function requireAddress(address: string): string {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  return address
}

function pageQuery(page: number, pageSize: number) {
  return { page: Math.max(1, Math.floor(page)), pageSize: Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(pageSize))) }
}

function reqAddress(rec: Rec, key: string, requestId: string | null): string {
  if (!isAddress(rec[key])) check.invalid(key, requestId)
  return rec[key] as string
}

function optUnix(rec: Rec, key: string, requestId: string | null): UnixSeconds | null {
  return check.optCount(rec, key, requestId)
}

// ── 出金（規格 v3 §4 WithdrawRequest → WithdrawProof；§13.3 代送）────────────────

export type AccountRole = 'user' | 'provider'

export interface RelayRef {
  requestId: string
  status: string
  txHash: string | null
}

export interface WithdrawProof {
  withdrawalId: string
  account: Address
  role: AccountRole
  amount: UsdcAmount
  token: Address
  nonce: number
  deadline: UnixSeconds
  signature: string
  vault: Address
  chainId: number
  /** 帳戶自行送出時呼叫的 Vault 函式 */
  method: 'userWithdraw' | 'providerWithdraw'
  /** 同一份簽名請求的重試：回傳的是先前簽出、仍有效的同一張 proof */
  replay: boolean
  /** 有要求代送時的代送請求；null 表示未要求代送 */
  relay: RelayRef | null
}

function parseRelayRef(value: unknown, requestId: string | null): RelayRef | null {
  if (value === null || value === undefined) return null
  const rec = check.asRecord(value, 'relay', requestId)
  if (typeof rec.requestId !== 'string' || rec.requestId === '') check.invalid('relay.requestId', requestId)
  return { requestId: rec.requestId as string, status: check.statusString(rec.status), txHash: check.optTxHash(rec, 'txHash') }
}

export function parseWithdrawProof(body: unknown, requestId: string | null = null): WithdrawProof {
  const rec = check.asRecord(body, 'withdraw', requestId)
  if (typeof rec.withdrawalId !== 'string') check.invalid('withdrawalId', requestId)
  const role = rec.role
  if (role !== 'user' && role !== 'provider') check.invalid('role', requestId)
  const method = rec.method
  if (method !== 'userWithdraw' && method !== 'providerWithdraw') check.invalid('method', requestId)
  if (typeof rec.signature !== 'string' || !SIG_RE.test(rec.signature)) check.invalid('signature', requestId)
  const nonce = check.reqCount(rec, 'nonce', requestId)
  const deadline = check.reqCount(rec, 'deadline', requestId)
  const chainId = check.reqCount(rec, 'chainId', requestId)
  return {
    withdrawalId: rec.withdrawalId as string,
    account: reqAddress(rec, 'account', requestId),
    role: role as AccountRole,
    amount: check.reqAmount(rec, 'amount', requestId),
    token: reqAddress(rec, 'token', requestId),
    nonce,
    deadline,
    signature: rec.signature as string,
    vault: reqAddress(rec, 'vault', requestId),
    chainId,
    method: method as WithdrawProof['method'],
    replay: rec.replay === true,
    relay: parseRelayRef(rec.relay, requestId),
  }
}

/** `POST /{user|provider}/{address}/withdraw`。不重試：同一份簽名重送時 Gateway 會回傳同一張 proof。 */
export async function requestWithdraw(
  role: AccountRole,
  address: string,
  body: { amount: string; timestamp: number; signature: string; relay: boolean },
  options: FetchOptions = {}
): Promise<WithdrawProof> {
  const { body: res, requestId } = await apiPost(`/${role}/${requireAddress(address)}/withdraw`, body, options)
  return parseWithdrawProof(res, requestId)
}

// ── Exit（規格 v3 §3「Exit 與結算」）──────────────────────────────────────────

export interface ExitRow {
  exitId: string
  amount: UsdcAmount
  claimable: UsdcAmount
  requestedAt: UnixSeconds | null
  claimableAt: UnixSeconds | null
  /** ACTIVE｜FINALIZED｜CANCELLED（其他值顯示為未知） */
  status: string
  payout: UsdcAmount | null
}

export function parseExitList(body: unknown, requestId: string | null = null): ExitRow[] {
  const rec = check.asRecord(body, 'exits', requestId)
  if (!Array.isArray(rec.data)) check.invalid('data', requestId)
  return (rec.data as unknown[]).map((item) => {
    const row = check.asRecord(item, 'exit', requestId)
    if (typeof row.exitId !== 'string' || !/^\d+$/.test(row.exitId)) check.invalid('exit.exitId', requestId)
    return {
      exitId: row.exitId as string,
      amount: check.reqAmount(row, 'amount', requestId),
      claimable: check.reqAmount(row, 'claimable', requestId),
      requestedAt: optUnix(row, 'requestedAt', requestId),
      claimableAt: optUnix(row, 'claimableAt', requestId),
      status: check.statusString(row.status),
      payout: check.optAmount(row, 'payout', requestId),
    }
  })
}

/** `GET /user/{address}/exit`：Indexer 鏡像的 Exit 紀錄（最近 10 筆）。 */
export async function fetchUserExits(address: string, options: FetchOptions = {}): Promise<ExitRow[]> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/exit`, options)
  return parseExitList(body, requestId)
}

// ── 爭議（規格 v3 §6）─────────────────────────────────────────────────────────

export interface Dispute {
  id: string
  onChainDisputeId: string | null
  macaroonId: string
  userAddress: Address
  providerAddress: Address
  /** OVERCHARGE｜SERVICE_NOT_DELIVERED */
  reason: string
  /** EVIDENCE_PERIOD｜RESOLVED｜REJECTED｜AUTO_RESOLVED｜TIMED_OUT… */
  status: string
  resolution: string | null
  disputedAmount: UsdcAmount
  bondAmount: UsdcAmount
  refundAmount: UsdcAmount | null
  slashAmount: UsdcAmount | null
  paidFromBalance: UsdcAmount | null
  paidFromStake: UsdcAmount | null
  unpaid: UsdcAmount | null
  evidenceDeadline: UnixSeconds | null
  resolvedAt: UnixSeconds | null
  openedTxHash: string | null
  closedTxHash: string | null
  createdAt: string | null
}

export interface DisputeEvidence {
  submitterAddress: Address | null
  submitterRole: string
  evidenceHash: string
  createdAt: string | null
}

export interface DisputeDetail extends Dispute {
  evidences: DisputeEvidence[]
}

export interface DisputeList {
  data: Dispute[]
  pagination: Pagination
}

function parseDispute(value: unknown, requestId: string | null): Dispute {
  const rec = check.asRecord(value, 'dispute', requestId)
  if (typeof rec.id !== 'string' || rec.id === '') check.invalid('dispute.id', requestId)
  if (typeof rec.macaroonId !== 'string' || rec.macaroonId === '') check.invalid('dispute.macaroonId', requestId)
  const onChainId = typeof rec.onChainDisputeId === 'string' && BYTES32_RE.test(rec.onChainDisputeId) ? rec.onChainDisputeId : null
  return {
    id: rec.id as string,
    onChainDisputeId: onChainId,
    macaroonId: rec.macaroonId as string,
    userAddress: reqAddress(rec, 'userAddress', requestId),
    providerAddress: reqAddress(rec, 'providerAddress', requestId),
    reason: check.statusString(rec.reason),
    status: check.statusString(rec.status),
    resolution: rec.resolution === null || rec.resolution === undefined ? null : check.statusString(rec.resolution),
    disputedAmount: check.reqAmount(rec, 'disputedAmount', requestId),
    bondAmount: check.reqAmount(rec, 'bondAmount', requestId),
    refundAmount: check.optAmount(rec, 'refundAmount', requestId),
    slashAmount: check.optAmount(rec, 'slashAmount', requestId),
    paidFromBalance: check.optAmount(rec, 'paidFromBalance', requestId),
    paidFromStake: check.optAmount(rec, 'paidFromStake', requestId),
    unpaid: check.optAmount(rec, 'unpaid', requestId),
    evidenceDeadline: optUnix(rec, 'evidenceDeadline', requestId),
    resolvedAt: optUnix(rec, 'resolvedAt', requestId),
    openedTxHash: check.optTxHash(rec, 'openedTxHash'),
    closedTxHash: check.optTxHash(rec, 'closedTxHash'),
    createdAt: check.optString(rec, 'createdAt'),
  }
}

export function parseDisputeList(body: unknown, requestId: string | null = null): DisputeList {
  const rec = check.asRecord(body, 'disputes', requestId)
  if (!Array.isArray(rec.data)) check.invalid('data', requestId)
  return {
    data: (rec.data as unknown[]).map((item) => parseDispute(item, requestId)),
    pagination: parsePagination(rec.pagination, requestId),
  }
}

export function parseDisputeDetail(body: unknown, requestId: string | null = null): DisputeDetail {
  const dispute = parseDispute(body, requestId)
  const rec = body as Rec
  const evidences = Array.isArray(rec.evidences)
    ? (rec.evidences as unknown[]).map((item) => {
        const e = check.asRecord(item, 'evidence', requestId)
        if (typeof e.evidenceHash !== 'string') check.invalid('evidence.evidenceHash', requestId)
        return {
          submitterAddress: check.optAddress(e, 'submitterAddress'),
          submitterRole: check.statusString(typeof e.submitterRole === 'string' ? e.submitterRole.toUpperCase() : e.submitterRole),
          evidenceHash: e.evidenceHash as string,
          createdAt: check.optString(e, 'createdAt'),
        }
      })
    : []
  return { ...dispute, evidences }
}

/** `GET /disputes?userAddress=|providerAddress=`（公開讀取）。 */
export async function fetchDisputes(
  args: { userAddress?: string; providerAddress?: string; page: number; pageSize: number },
  options: FetchOptions = {}
): Promise<DisputeList> {
  const { body, requestId } = await apiGet('/disputes', {
    ...options,
    query: {
      ...pageQuery(args.page, args.pageSize),
      userAddress: args.userAddress ? requireAddress(args.userAddress) : undefined,
      providerAddress: args.providerAddress ? requireAddress(args.providerAddress) : undefined,
    },
  })
  return parseDisputeList(body, requestId)
}

/** `GET /disputes/{id}`：id 可為 Gateway 的 UUID 或鏈上的 disputeId（bytes32）。 */
export async function fetchDispute(id: string, options: FetchOptions = {}): Promise<DisputeDetail> {
  if (!/^[0-9a-fA-Fx-]{1,80}$/.test(id)) throw new ApiError({ kind: 'config', message: t("爭議編號格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/disputes/${id}`, options)
  return parseDisputeDetail(body, requestId)
}

// ── 單筆結算狀態（開爭議所需參數）────────────────────────────────────────────

export interface SettlementView {
  ticket: Ticket
  /** null = 鏈上狀態未知（RPC 不可用），不是「未結算」 */
  onChain: null | { settled: false } | { settled: true; user: Address; provider: Address; amount: UsdcAmount; postedAt: UnixSeconds }
  dispute: Dispute | null
  disputeParams: null | {
    contract: Address
    /** bytes32；openDispute 的第一個參數 */
    macaroonId: string
    maxDisputableAmount: UsdcAmount
    windowEndsAt: UnixSeconds
    bondForFullAmount: UsdcAmount
  }
}

export function parseSettlementView(body: unknown, requestId: string | null = null): SettlementView {
  const rec = check.asRecord(body, 'settlement', requestId)
  const ticket = check.parseTicket(rec.ticket, requestId)
  let onChain: SettlementView['onChain'] = null
  if (rec.onChain !== null && rec.onChain !== undefined) {
    const oc = check.asRecord(rec.onChain, 'onChain', requestId)
    if (oc.settled === true) {
      onChain = {
        settled: true,
        user: reqAddress(oc, 'user', requestId),
        provider: reqAddress(oc, 'provider', requestId),
        amount: check.reqAmount(oc, 'amount', requestId),
        postedAt: check.reqCount(oc, 'postedAt', requestId),
      }
    } else if (oc.settled === false) {
      onChain = { settled: false }
    } else {
      check.invalid('onChain.settled', requestId)
    }
  }
  let disputeParams: SettlementView['disputeParams'] = null
  if (rec.disputeParams !== null && rec.disputeParams !== undefined) {
    const dp = check.asRecord(rec.disputeParams, 'disputeParams', requestId)
    if (typeof dp.macaroonId !== 'string' || !BYTES32_RE.test(dp.macaroonId)) check.invalid('disputeParams.macaroonId', requestId)
    disputeParams = {
      contract: reqAddress(dp, 'contract', requestId),
      macaroonId: dp.macaroonId as string,
      maxDisputableAmount: check.reqAmount(dp, 'maxDisputableAmount', requestId),
      windowEndsAt: check.reqCount(dp, 'windowEndsAt', requestId),
      bondForFullAmount: check.reqAmount(dp, 'bondForFullAmount', requestId),
    }
  }
  return {
    ticket,
    onChain,
    dispute: rec.dispute ? parseDispute(rec.dispute, requestId) : null,
    disputeParams,
  }
}

/** `GET /settlements/{macaroonId}`（公開讀取）。 */
export async function fetchSettlement(macaroonId: string, options: FetchOptions = {}): Promise<SettlementView> {
  if (!/^[0-9a-zA-Z-]{1,80}$/.test(macaroonId)) throw new ApiError({ kind: 'config', message: t("憑證編號格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/settlements/${macaroonId}`, options)
  return parseSettlementView(body, requestId)
}

// ── 結算證據（AuthQuery 簽名查詢；規格 v3 §4）─────────────────────────────────

export interface AuthHeaders {
  account: string
  timestamp: number
  signature: string
}

function authHeaderRecord(auth: AuthHeaders): Record<string, string> {
  return {
    'X-Auth-Account': auth.account,
    'X-Auth-Timestamp': String(auth.timestamp),
    'X-Auth-Signature': auth.signature,
  }
}

/**
 * 一頁結算證據。證據包（evidence）原樣保存，之後由供應商自行送鏈結算時使用；這裡只檢查最外層結構。
 * 匯出檔的組成見 libs/evidence-export.ts（buildEvidenceExport）。
 */
export interface EvidencePage {
  data: { macaroonId: string; status: string; onChainStatus: string; evidence: unknown }[]
  pagination: Pagination
  /**
   * 游標分頁的下一頁（帶 `cursor` 查詢時才有）：字串＝還有下一頁，null＝沒有更多。
   * `undefined` 代表回應沒有這個欄位（舊版 Gateway 只支援頁碼分頁），呼叫端改以頁碼逐頁取得。
   */
  nextCursor: string | null | undefined
}

/** 游標是 Gateway 產生的不透明字串：只檢查是不含空白的可列印 ASCII、長度有上限（送出時由 URLSearchParams 編碼）。 */
const CURSOR_RE = /^[\x21-\x7E]{1,1024}$/

export function parseEvidencePage(body: unknown, requestId: string | null = null): EvidencePage {
  const rec = check.asRecord(body, 'evidence', requestId)
  if (!Array.isArray(rec.data)) check.invalid('data', requestId)
  let nextCursor: EvidencePage['nextCursor'] = undefined
  if (rec.nextCursor === null) nextCursor = null
  else if (rec.nextCursor !== undefined) {
    if (typeof rec.nextCursor !== 'string' || !CURSOR_RE.test(rec.nextCursor)) check.invalid('nextCursor', requestId)
    nextCursor = rec.nextCursor as string
  }
  return {
    data: (rec.data as unknown[]).map((item) => {
      const row = check.asRecord(item, 'evidence.item', requestId)
      if (typeof row.macaroonId !== 'string') check.invalid('evidence.macaroonId', requestId)
      const evidence = check.asRecord(row.evidence, 'evidence.evidence', requestId)
      if (evidence.version !== 'x402-evidence-v3') check.invalid('evidence.version', requestId)
      return {
        macaroonId: row.macaroonId as string,
        status: check.statusString(row.status),
        onChainStatus: check.statusString(row.onChainStatus),
        evidence,
      }
    }),
    pagination: parsePagination(rec.pagination, requestId),
    nextCursor,
  }
}

/** 證據匯出每頁上限（Gateway 的 `/provider/{address}/evidence` 接受 1～200；舊版 Gateway 會自行降到它的上限）。 */
export const EVIDENCE_PAGE_SIZE = 200

export interface EvidencePageQuery {
  /**
   * 游標分頁：空字串＝從頭開始，之後帶上一頁的 nextCursor。省略（undefined）時改用 `page` 的頁碼分頁。
   */
  cursor?: string
  page?: number
  pageSize?: number
  /** 以逗號分隔的上鏈狀態（NONE、QUEUED、SENDING、POSTED、VOID）；省略為全部 */
  onChainStatus?: string
}

/** `GET /provider/{address}/evidence`：AuthQuery 的 macaroonId 為 "*"。 */
export async function fetchProviderEvidence(
  address: string,
  args: EvidencePageQuery,
  auth: AuthHeaders,
  options: FetchOptions = {}
): Promise<EvidencePage> {
  if (args.cursor !== undefined && args.cursor !== '' && !CURSOR_RE.test(args.cursor)) {
    throw new ApiError({ kind: 'config', message: t("分頁游標格式錯誤，請求未送出") })
  }
  const pageSize = Math.min(EVIDENCE_PAGE_SIZE, Math.max(1, Math.floor(args.pageSize ?? EVIDENCE_PAGE_SIZE)))
  const { body, requestId } = await apiGet(`/provider/${requireAddress(address)}/evidence`, {
    ...options,
    headers: authHeaderRecord(auth),
    query:
      args.cursor !== undefined
        ? { cursor: args.cursor, pageSize, onChainStatus: args.onChainStatus }
        : { page: Math.max(1, Math.floor(args.page ?? 1)), pageSize, onChainStatus: args.onChainStatus },
  })
  return parseEvidencePage(body, requestId)
}

/** `GET /macaroons/{id}/evidence`：單張憑證的證據（使用者或供應商本人）。原樣回傳 JSON。 */
export async function fetchMacaroonEvidence(macaroonId: string, auth: AuthHeaders, options: FetchOptions = {}): Promise<unknown> {
  if (!/^[0-9a-zA-Z-]{1,80}$/.test(macaroonId)) throw new ApiError({ kind: 'config', message: t("憑證編號格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/macaroons/${macaroonId}/evidence`, { ...options, headers: authHeaderRecord(auth) })
  const rec = check.asRecord(body, 'evidence', requestId)
  check.asRecord(rec.evidence, 'evidence.evidence', requestId)
  return body
}

// ── Gasless 入金（規格 v3 §13.2）──────────────────────────────────────────────

export interface UsdcDomain {
  name: string
  version: string
  chainId: number
  verifyingContract: Address
}

export interface GaslessDepositConfig {
  chainId: number
  router: Address
  usdc: Address
  vault: Address
  minFee: UsdcAmount
  minAmount: UsdcAmount
  maxAmount: UsdcAmount
  minValiditySeconds: number
  usdcDomain: UsdcDomain | null
  feeRecipient: Address
  /** keccak256("x402.DepositRouter.depositWithAuthorization")；nonce 的第一個欄位 */
  nonceTag: string
}

/** 來源鏈的代送燒毀（`POST /gasless/burn`）；簽名的鏈是來源鏈，受益人在目標鏈的 Vault。 */
export interface GaslessBurnConfig {
  chainId: number
  router: Address
  usdc: Address
  destinationChainId: number
  destinationDomain: number
  solver: Address
  minFee: UsdcAmount
  minAmount: UsdcAmount
  maxAmount: UsdcAmount
  minValiditySeconds: number
  usdcDomain: UsdcDomain | null
  feeRecipient: Address
  /** keccak256("x402.SourceRouter.burnWithAuthorization")；nonce 的第一個欄位 */
  nonceTag: string
}

export interface GaslessConfig {
  enabled: boolean
  deposit: GaslessDepositConfig | null
  /** @deprecated 等於 burns[0]（舊版 Gateway 的單一 burn）；依來源鏈選用時改用 gaslessBurnFor */
  burn: GaslessBurnConfig | null
  /** 每條有 SourceRouter 的來源鏈一筆；舊版 Gateway 只有 burn 時為 [burn] */
  burns: GaslessBurnConfig[]
  withdraw: { enabled: boolean; dailyLimit: number | null }
  maxPendingPerAccount: number | null
}

function parseUsdcDomain(value: unknown, field: string, requestId: string | null): UsdcDomain | null {
  if (!value) return null
  const dom = check.asRecord(value, `${field}.usdcDomain`, requestId)
  if (typeof dom.name !== 'string' || typeof dom.version !== 'string') check.invalid(`${field}.usdcDomain`, requestId)
  const domain: UsdcDomain = {
    name: dom.name as string,
    version: dom.version as string,
    chainId: Number(dom.chainId),
    verifyingContract: reqAddress(dom, 'verifyingContract', requestId),
  }
  if (!Number.isSafeInteger(domain.chainId)) check.invalid(`${field}.usdcDomain.chainId`, requestId)
  return domain
}

function parseBurnConfig(value: unknown, field: string, requestId: string | null): GaslessBurnConfig | null {
  const b = value as Rec | undefined
  if (!b || typeof b !== 'object' || b.enabled !== true) return null
  const nonce = check.asRecord(b.nonce, `${field}.nonce`, requestId)
  if (typeof nonce.tag !== 'string' || !BYTES32_RE.test(nonce.tag)) check.invalid(`${field}.nonce.tag`, requestId)
  return {
    chainId: check.reqCount(b, 'chainId', requestId),
    router: reqAddress(b, 'router', requestId),
    usdc: reqAddress(b, 'usdc', requestId),
    destinationChainId: check.reqCount(b, 'destinationChainId', requestId),
    destinationDomain: check.reqCount(b, 'destinationDomain', requestId),
    solver: reqAddress(b, 'solver', requestId),
    minFee: check.reqAmount(b, 'minFee', requestId),
    minAmount: check.reqAmount(b, 'minAmount', requestId),
    maxAmount: check.reqAmount(b, 'maxAmount', requestId),
    minValiditySeconds: check.reqCount(b, 'minValiditySeconds', requestId),
    usdcDomain: parseUsdcDomain(b.usdcDomain, field, requestId),
    feeRecipient: reqAddress(b, 'feeRecipient', requestId),
    nonceTag: nonce.tag as string,
  }
}

/** 這條來源鏈的免 gas 燒毀設定；沒有時回傳 null。只比對 chainId，不因為只有一筆就拿來用在別條鏈。 */
export function gaslessBurnFor(config: GaslessConfig, sourceChainId: number): GaslessBurnConfig | null {
  return config.burns.find((burn) => burn.chainId === sourceChainId) ?? null
}

export function parseGaslessConfig(body: unknown, requestId: string | null = null): GaslessConfig {
  const rec = check.asRecord(body, 'gasless', requestId)
  let deposit: GaslessDepositConfig | null = null
  const d = rec.deposit as Rec | undefined
  if (d && typeof d === 'object' && d.enabled === true) {
    const nonce = check.asRecord(d.nonce, 'deposit.nonce', requestId)
    if (typeof nonce.tag !== 'string' || !BYTES32_RE.test(nonce.tag)) check.invalid('deposit.nonce.tag', requestId)
    const usdcDomain = parseUsdcDomain(d.usdcDomain, 'deposit', requestId)
    deposit = {
      chainId: check.reqCount(d, 'chainId', requestId),
      router: reqAddress(d, 'router', requestId),
      usdc: reqAddress(d, 'usdc', requestId),
      vault: reqAddress(d, 'vault', requestId),
      minFee: check.reqAmount(d, 'minFee', requestId),
      minAmount: check.reqAmount(d, 'minAmount', requestId),
      maxAmount: check.reqAmount(d, 'maxAmount', requestId),
      minValiditySeconds: check.reqCount(d, 'minValiditySeconds', requestId),
      usdcDomain,
      feeRecipient: reqAddress(d, 'feeRecipient', requestId),
      nonceTag: nonce.tag as string,
    }
  }
  // 多來源鏈版本：burns[] 每條有 SourceRouter 的來源鏈一筆；舊版 Gateway 只有單一的 burn
  const burns: GaslessBurnConfig[] = Array.isArray(rec.burns)
    ? (rec.burns as unknown[]).flatMap((item, i) => {
        const parsed = parseBurnConfig(item, `burns[${i}]`, requestId)
        return parsed ? [parsed] : []
      })
    : []
  const legacyBurn = parseBurnConfig(rec.burn, 'burn', requestId)
  if (!Array.isArray(rec.burns) && legacyBurn) burns.push(legacyBurn)
  const w = (rec.withdraw ?? {}) as Rec
  return {
    enabled: rec.enabled === true,
    deposit,
    burn: burns[0] ?? legacyBurn,
    burns,
    withdraw: { enabled: w.enabled === true, dailyLimit: typeof w.dailyLimit === 'number' ? w.dailyLimit : null },
    maxPendingPerAccount: typeof rec.maxPendingPerAccount === 'number' ? rec.maxPendingPerAccount : null,
  }
}

export async function fetchGaslessConfig(options: FetchOptions = {}): Promise<GaslessConfig> {
  const { body, requestId } = await apiGet('/gasless/config', options)
  return parseGaslessConfig(body, requestId)
}

export interface RelayRequest {
  id: string
  kind: string
  /** QUEUED｜SENT｜CONFIRMED｜FAILED｜EXPIRED｜CANCELLED */
  status: string
  finalized: boolean
  chainId: number | null
  account: Address
  beneficiary: Address | null
  amount: UsdcAmount
  fee: UsdcAmount
  netAmount: UsdcAmount
  validBefore: number | null
  txHash: string | null
  external: boolean
  lastError: string | null
  createdAt: UnixSeconds | null
  /** 入金：交易已生效／Gateway 帳本已反映 */
  credit: { onChain: boolean; ledgerApplied: boolean } | null
  /** 出金代送：對應的出金紀錄 */
  withdrawal: { id: string; status: string | null; txHash: string | null } | null
  /** 跨鏈燒毀：燒毀確認後由來源鏈監看建立跨鏈入金；crossChainDepositId 出現前為 null */
  burn: { crossChainDepositId: string | null } | null
  replay: boolean
}

export function parseRelayRequest(body: unknown, requestId: string | null = null): RelayRequest {
  const rec = check.asRecord(body, 'relayRequest', requestId)
  if (typeof rec.id !== 'string' || rec.id === '') check.invalid('id', requestId)
  const credit = rec.credit && typeof rec.credit === 'object' ? (rec.credit as Rec) : null
  const withdrawal = rec.withdrawal && typeof rec.withdrawal === 'object' ? (rec.withdrawal as Rec) : null
  const burn = rec.burn && typeof rec.burn === 'object' ? (rec.burn as Rec) : null
  return {
    id: rec.id as string,
    kind: check.statusString(rec.kind),
    status: check.statusString(rec.status),
    finalized: rec.finalized === true,
    chainId: check.optCount(rec, 'chainId', requestId),
    account: reqAddress(rec, 'account', requestId),
    beneficiary: check.optAddress(rec, 'beneficiary'),
    amount: check.reqAmount(rec, 'amount', requestId),
    fee: check.reqAmount(rec, 'fee', requestId),
    netAmount: check.reqAmount(rec, 'netAmount', requestId),
    validBefore: typeof rec.validBefore === 'number' ? rec.validBefore : null,
    txHash: check.optTxHash(rec, 'txHash'),
    external: rec.external === true,
    lastError: check.optString(rec, 'lastError'),
    createdAt: check.optCount(rec, 'createdAt', requestId),
    credit: credit ? { onChain: credit.onChain === true, ledgerApplied: credit.ledgerApplied === true } : null,
    withdrawal: withdrawal
      ? {
          id: String(withdrawal.id ?? ''),
          status: typeof withdrawal.status === 'string' ? check.statusString(withdrawal.status) : null,
          txHash: check.optTxHash(withdrawal, 'txHash'),
        }
      : null,
    burn: burn ? { crossChainDepositId: typeof burn.crossChainDepositId === 'string' ? burn.crossChainDepositId : null } : null,
    replay: rec.replay === true,
  }
}

export interface GaslessDepositSubmission {
  chainId: number
  from: string
  beneficiary: string
  amount: string
  fee: string
  feeRecipient: string
  validAfter: string
  validBefore: string
  salt: string
  signature: string
}

/** `POST /gasless/deposit`。同一份簽名重送時回傳同一筆請求（replay=true）。 */
export async function submitGaslessDeposit(payload: GaslessDepositSubmission, options: FetchOptions = {}): Promise<RelayRequest> {
  const { body, requestId } = await apiPost('/gasless/deposit', payload, options)
  return parseRelayRequest(body, requestId)
}

export interface GaslessBurnSubmission extends GaslessDepositSubmission {
  /** 簽名所在的來源鏈（多來源鏈版本新增）；chainId 仍送出同一個值，給舊版 Gateway 使用 */
  sourceChainId: number
  maxFee: string
  minFinalityThreshold: number
}

/** `POST /gasless/burn`：來源鏈的代送燒毀。同一份簽名重送時回傳同一筆請求（replay=true）。 */
export async function submitGaslessBurn(payload: GaslessBurnSubmission, options: FetchOptions = {}): Promise<RelayRequest> {
  // 兩個欄位不同時 Gateway 回 40001；在這裡先擋下，請求不送出
  if (payload.sourceChainId !== payload.chainId) throw new ApiError({ kind: 'config', message: t("來源鏈與簽名的鏈不同，請求未送出") })
  const { body, requestId } = await apiPost('/gasless/burn', payload, options)
  return parseRelayRequest(body, requestId)
}

export interface RelayRequestList {
  data: RelayRequest[]
  pagination: Pagination
}

/**
 * `GET /user/{address}/gasless/requests`：付款人、出金帳戶或受益人為此地址的代送請求（FE-REQ-06）。
 * 單筆格式錯誤時整頁視為無效：清單是用來追蹤資金的，不能默默少一筆。
 */
export async function fetchUserRelayRequests(
  address: string,
  args: { page: number; pageSize: number },
  options: FetchOptions = {}
): Promise<RelayRequestList> {
  const { body, requestId } = await apiGet(`/user/${requireAddress(address)}/gasless/requests`, {
    ...options,
    query: { page: Math.max(1, Math.floor(args.page)), pageSize: Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(args.pageSize))) },
  })
  return parseRelayRequestList(body, requestId)
}

export function parseRelayRequestList(body: unknown, requestId: string | null = null): RelayRequestList {
  const rec = check.asRecord(body, 'relayRequests', requestId)
  if (!Array.isArray(rec.data)) check.invalid('data', requestId)
  return { data: (rec.data as unknown[]).map((x) => parseRelayRequest(x, requestId)), pagination: parsePagination(rec.pagination, requestId) }
}

export async function fetchRelayRequest(id: string, options: FetchOptions = {}): Promise<RelayRequest> {
  if (!/^[0-9a-fA-F-]{36}$/.test(id)) throw new ApiError({ kind: 'config', message: t("代送請求編號格式錯誤，請求未送出") })
  const { body, requestId } = await apiGet(`/gasless/requests/${id}`, options)
  return parseRelayRequest(body, requestId)
}

// ── Zap（規格 v3 §14；目標鏈的 zapAndDeposit 與來源鏈的 zapAndBurn）───────────

export interface ZapToken {
  address: Address
  symbol: string
  decimals: number
  native: boolean
  test: boolean
}

export interface ZapSide {
  quotable: boolean
  chainId: number
  router: Address
  usdc: Address
  weth: Address
  /** Gateway 報價使用的 QuoterV2；只用來與釘選值比對，獨立估價一律用釘選值（libs/zap-validate.ts） */
  quoter: Address | null
  tokens: ZapToken[]
}

export interface ZapConfig {
  destination: ZapSide | null
  /** @deprecated 等於 sources[0]（舊版 Gateway 的單一 source）；依來源鏈選用時改用 zapSourceFor */
  source: ZapSide | null
  /** 每條有跨鏈 Zap 的來源鏈一筆；舊版 Gateway 只有 source 時為 [source] */
  sources: ZapSide[]
  defaultSlippageBps: number
  maxSlippageBps: number
  deadlineSeconds: number
}

function parseZapSide(value: unknown, field: string, requestId: string | null): ZapSide | null {
  const d = value as Rec | undefined
  if (!d || typeof d !== 'object' || d.enabled !== true) return null
  if (!Array.isArray(d.tokens)) check.invalid(`${field}.tokens`, requestId)
  return {
    quotable: d.quotable === true,
    chainId: check.reqCount(d, 'chainId', requestId),
    router: reqAddress(d, 'router', requestId),
    usdc: reqAddress(d, 'usdc', requestId),
    weth: reqAddress(d, 'weth', requestId),
    quoter: check.optAddress(d, 'quoter'),
    tokens: (d.tokens as unknown[]).map((item) => {
      const t = check.asRecord(item, 'token', requestId)
      if (typeof t.symbol !== 'string' || typeof t.decimals !== 'number') check.invalid('token', requestId)
      return {
        address: reqAddress(t, 'address', requestId),
        symbol: (t.symbol as string).slice(0, 12),
        decimals: t.decimals as number,
        native: t.native === true,
        test: t.test === true,
      }
    }),
  }
}

export function parseZapConfig(body: unknown, requestId: string | null = null): ZapConfig {
  const rec = check.asRecord(body, 'zap', requestId)
  const num = (key: string, fallback: number) => (typeof rec[key] === 'number' ? (rec[key] as number) : fallback)
  // 多來源鏈版本：sources[] 每條有 Zap 的來源鏈一筆；舊版 Gateway 只有單一的 source
  const sources: ZapSide[] = Array.isArray(rec.sources)
    ? (rec.sources as unknown[]).flatMap((item, i) => {
        const side = parseZapSide(item, `sources[${i}]`, requestId)
        return side ? [side] : []
      })
    : []
  const legacySource = parseZapSide(rec.source, 'source', requestId)
  if (!Array.isArray(rec.sources) && legacySource) sources.push(legacySource)
  return {
    destination: parseZapSide(rec.destination, 'destination', requestId),
    source: sources[0] ?? legacySource,
    sources,
    defaultSlippageBps: num('defaultSlippageBps', 50),
    maxSlippageBps: num('maxSlippageBps', 500),
    deadlineSeconds: num('deadlineSeconds', 600),
  }
}

/** 這條來源鏈的跨鏈 Zap 設定；沒有時回傳 null。 */
export function zapSourceFor(config: ZapConfig, sourceChainId: number): ZapSide | null {
  return config.sources.find((side) => side.chainId === sourceChainId) ?? null
}

export async function fetchZapConfig(options: FetchOptions = {}): Promise<ZapConfig> {
  const { body, requestId } = await apiGet('/zap/config', options)
  return parseZapConfig(body, requestId)
}

export interface ZapQuote {
  chainId: number
  router: Address
  tokenIn: Address
  native: boolean
  amountIn: string
  amountOut: UsdcAmount
  minUsdcOut: UsdcAmount
  slippageBps: number
  swaps: { tokenIn: Address; amountIn: string; path: string }[]
  /** ETH 輸入時 msg.value 必須等於這個值（wei） */
  value: string
  deadline: UnixSeconds
  approval: { token: Address; spender: Address; amount: string } | null
  /** Gateway 的路徑說明；畫面一律顯示由 swaps[0].path 解碼的路徑，這裡只用來核對兩者一致（N-7） */
  route: { path: string; tokens: Address[]; fees: number[] }
  quotedAtBlock: number | null
  /** 只有跨鏈 Zap：燒毀的條件（Circle 費用上限依試算估計） */
  burn: { mode: string; minFinalityThreshold: number; maxFee: string; destinationChainId: number } | null
}

export function parseZapQuote(body: unknown, requestId: string | null = null): ZapQuote {
  const rec = check.asRecord(body, 'quote', requestId)
  if (!Array.isArray(rec.swaps) || rec.swaps.length === 0) check.invalid('swaps', requestId)
  const route = check.asRecord(rec.route, 'route', requestId)
  if (!Array.isArray(route.tokens) || !Array.isArray(route.fees)) check.invalid('route', requestId)
  if (typeof route.path !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(route.path)) check.invalid('route.path', requestId)
  let approval: ZapQuote['approval'] = null
  if (rec.approval) {
    const a = check.asRecord(rec.approval, 'approval', requestId)
    approval = { token: reqAddress(a, 'token', requestId), spender: reqAddress(a, 'spender', requestId), amount: check.reqAmount(a, 'amount', requestId) }
  }
  let burn: ZapQuote['burn'] = null
  if (rec.burn) {
    const b = check.asRecord(rec.burn, 'burn', requestId)
    if (typeof b.mode !== 'string') check.invalid('burn.mode', requestId)
    burn = {
      mode: b.mode as string,
      minFinalityThreshold: check.reqCount(b, 'minFinalityThreshold', requestId),
      maxFee: check.reqAmount(b, 'maxFee', requestId),
      destinationChainId: check.reqCount(b, 'destinationChainId', requestId),
    }
  }
  return {
    chainId: check.reqCount(rec, 'chainId', requestId),
    router: reqAddress(rec, 'router', requestId),
    tokenIn: reqAddress(rec, 'tokenIn', requestId),
    native: rec.native === true,
    amountIn: check.reqAmount(rec, 'amountIn', requestId),
    amountOut: check.reqAmount(rec, 'amountOut', requestId),
    minUsdcOut: check.reqAmount(rec, 'minUsdcOut', requestId),
    slippageBps: check.reqCount(rec, 'slippageBps', requestId),
    swaps: (rec.swaps as unknown[]).map((item) => {
      const s = check.asRecord(item, 'swap', requestId)
      if (typeof s.path !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(s.path)) check.invalid('swap.path', requestId)
      return { tokenIn: reqAddress(s, 'tokenIn', requestId), amountIn: check.reqAmount(s, 'amountIn', requestId), path: s.path as string }
    }),
    value: isAmountString(rec.value) ? (rec.value as string) : '0',
    deadline: check.reqCount(rec, 'deadline', requestId),
    approval,
    route: {
      path: route.path as string,
      tokens: (route.tokens as unknown[]).filter(isAddress) as Address[],
      fees: (route.fees as unknown[]).filter((f): f is number => typeof f === 'number'),
    },
    quotedAtBlock: check.optCount(rec, 'quotedAtBlock', requestId),
    burn,
  }
}

/**
 * `GET /zap/quote`：唯讀試算（Uniswap QuoterV2）。tokenIn 為 'ETH' 或 ERC-20 地址；amountIn 為最小單位整數字串。
 * chainId 是目標鏈時為同鏈 Zap，是來源鏈時為跨鏈 Zap（mode 只用於跨鏈）。
 */
export async function fetchZapQuote(
  args: { chainId: number; tokenIn: string; amountIn: string; slippageBps: number; mode?: 'solver' | 'fast' },
  options: FetchOptions = {}
): Promise<ZapQuote> {
  const { body, requestId } = await apiGet('/zap/quote', {
    ...options,
    query: { chainId: args.chainId, tokenIn: args.tokenIn, amountIn: args.amountIn, slippageBps: args.slippageBps, mode: args.mode },
  })
  return parseZapQuote(body, requestId)
}
