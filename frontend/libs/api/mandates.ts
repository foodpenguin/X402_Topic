import { t } from '@/libs/i18n'
/**
 * 支出委託與代理政策的 Gateway 端點（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.3 節；Backend/docs/Gateway_interface.yaml 的 mandate 區）：
 *   GET  /mandates?owner=            擁有者的委託（鏡像與額度；公開，D18）
 *   GET  /mandates/{hash}            單一委託（含兩份簽名與登記區塊）
 *   POST /mandates/register          代送登記（擁有者簽 SpendingMandate、委派金鑰簽 DelegateAcceptance）
 *   POST /mandates/revoke            代送撤銷（擁有者簽 RevokeMandate；已登記或尚未登記的都可以）
 *   POST /policies                   上傳擁有者簽名的政策
 *   GET  /policies/{hash}[?version]  現行（或指定版本）的政策
 * 代送進度用 `GET /gasless/requests/{relayId}`（libs/api/funds.ts 的 fetchRelayRequest）。
 *
 * 原則同 validate.ts：金額必須是整數字串（remaining 可為負：不截成 0）；核心欄位不符時整筆回應視為無效。
 * 簽名一律由使用者的錢包產生，這裡只負責傳送。
 */
import { apiGet, apiPost, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import { check, isAddress, isAmountString } from './validate'

type FetchOptions = Omit<ApiGetOptions, 'query'>
type Rec = Record<string, unknown>

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/

export interface MandatePolicyRef {
  version: number
  policyHash: string
  issuedAt: number
}

/** 委託的鏡像與額度。未登記就被撤銷的雜湊只有 mandateHash、owner、revokedAt（其餘為 null） */
export interface GatewayMandate {
  mandateHash: string
  chainId: number | null
  owner: string
  delegate: string | null
  maxPerLock: string | null
  totalCap: string | null
  validAfter: number | null
  expiresAt: number | null
  registerBy: number | null
  salt: string | null
  registered: boolean
  registerTxHash: string | null
  /** 鏈上撤銷時間（Unix 秒）；null 表示未撤銷 */
  revokedAt: number | null
  /** 鏈上 mandateSpent 的鏡像（毛額，含手續費）；已用額度不回沖 */
  used: string
  /** 額度占用（LOCKED，以及 SETTLED 但尚未上鏈入帳且未釋放的憑證的 maxCap，含回報 0） */
  open: string
  /** open 之中回報 0 的部分 */
  openZeroReport: string
  /** totalCap − used − open；可為負值，原樣顯示；未登記為 null */
  remaining: string | null
  /** 對帳不符而暫停簽發的原因；null 表示正常 */
  pausedReason: string | null
  policy: MandatePolicyRef | null
}

/** 單一委託（證據包 v2 用）：多了兩份簽名與登記區塊 */
export interface GatewayMandateDetail extends GatewayMandate {
  ownerSignature: string | null
  delegateSignature: string | null
  registerBlock: number | null
}

function bytes32(rec: Rec, key: string, requestId: string | null): string {
  const v = rec[key]
  if (typeof v !== 'string' || !BYTES32_RE.test(v)) check.invalid(key, requestId)
  return (v as string).toLowerCase()
}

function optBytes32(rec: Rec, key: string, requestId: string | null): string | null {
  const v = rec[key]
  if (v === null || v === undefined) return null
  if (typeof v !== 'string' || !BYTES32_RE.test(v)) check.invalid(key, requestId)
  return (v as string).toLowerCase()
}

/** 時間與區塊：非負的安全整數；也接受十進位字串（欄位在 OpenAPI 的型別是字串或整數）；null 或沒有是 null */
function optUnixField(rec: Rec, key: string, requestId: string | null): number | null {
  const v = rec[key]
  if (v === null || v === undefined) return null
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number(v)
  return check.invalid(key, requestId)
}

function optAmountField(rec: Rec, key: string, requestId: string | null): string | null {
  const v = rec[key]
  if (v === null || v === undefined) return null
  if (!isAmountString(v)) check.invalid(key, requestId)
  return v as string
}

function reqAmountField(rec: Rec, key: string, requestId: string | null): string {
  const v = optAmountField(rec, key, requestId)
  if (v === null) check.invalid(key, requestId)
  return v as string
}

function parsePolicyRef(value: unknown, requestId: string | null): MandatePolicyRef | null {
  if (value === null || value === undefined) return null
  const rec = check.asRecord(value, 'mandate.policy', requestId)
  const version = optUnixField(rec, 'version', requestId)
  const issuedAt = optUnixField(rec, 'issuedAt', requestId)
  if (version === null || version < 1 || issuedAt === null) check.invalid('policy', requestId)
  return { version: version as number, policyHash: bytes32(rec, 'policyHash', requestId), issuedAt: issuedAt as number }
}

export function parseMandate(body: unknown, requestId: string | null = null): GatewayMandate {
  const rec = check.asRecord(body, 'mandate', requestId)
  if (!isAddress(rec.owner)) check.invalid('owner', requestId)
  const delegate = rec.delegate === null || rec.delegate === undefined ? null : rec.delegate
  if (delegate !== null && !isAddress(delegate)) check.invalid('delegate', requestId)
  const salt = rec.salt === null || rec.salt === undefined ? null : rec.salt
  if (salt !== null && (typeof salt !== 'string' || !BYTES32_RE.test(salt))) check.invalid('salt', requestId)
  const txHash = rec.registerTxHash === null || rec.registerTxHash === undefined ? null : rec.registerTxHash
  if (txHash !== null && (typeof txHash !== 'string' || !BYTES32_RE.test(txHash))) check.invalid('registerTxHash', requestId)
  return {
    mandateHash: bytes32(rec, 'mandateHash', requestId),
    chainId: optUnixField(rec, 'chainId', requestId),
    owner: rec.owner as string,
    delegate: delegate as string | null,
    maxPerLock: optAmountField(rec, 'maxPerLock', requestId),
    totalCap: optAmountField(rec, 'totalCap', requestId),
    validAfter: optUnixField(rec, 'validAfter', requestId),
    expiresAt: optUnixField(rec, 'expiresAt', requestId),
    registerBy: optUnixField(rec, 'registerBy', requestId),
    salt: salt as string | null,
    registered: rec.registered === true,
    registerTxHash: txHash as string | null,
    revokedAt: optUnixField(rec, 'revokedAt', requestId),
    used: reqAmountField(rec, 'used', requestId),
    open: reqAmountField(rec, 'open', requestId),
    openZeroReport: reqAmountField(rec, 'openZeroReport', requestId),
    remaining: optAmountField(rec, 'remaining', requestId),
    pausedReason: check.optString(rec, 'pausedReason'),
    policy: parsePolicyRef(rec.policy, requestId),
  }
}

export function parseMandateDetail(body: unknown, requestId: string | null = null): GatewayMandateDetail {
  const base = parseMandate(body, requestId)
  const rec = body as Rec
  return {
    ...base,
    ownerSignature: check.optString(rec, 'ownerSignature'),
    delegateSignature: check.optString(rec, 'delegateSignature'),
    registerBlock: optUnixField(rec, 'registerBlock', requestId),
  }
}

export function parseMandateList(body: unknown, requestId: string | null = null): GatewayMandate[] {
  const rec = check.asRecord(body, 'mandates', requestId)
  if (!Array.isArray(rec.mandates)) check.invalid('mandates', requestId)
  return (rec.mandates as unknown[]).map((m) => parseMandate(m, requestId))
}

function requireAddress(address: string): string {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
  return address
}

function requireHash(hash: string): string {
  if (!BYTES32_RE.test(hash)) throw new ApiError({ kind: 'config', message: t("委託編號格式錯誤，請求未送出") })
  return hash.toLowerCase()
}

/** 擁有者的委託（新的在前，最多 200 筆） */
export async function fetchOwnerMandates(owner: string, options: FetchOptions = {}): Promise<GatewayMandate[]> {
  const { body, requestId } = await apiGet('/mandates', { ...options, query: { owner: requireAddress(owner) } })
  return parseMandateList(body, requestId)
}

/** 單一委託；Indexer 還沒有紀錄時 404（40406，以 isMandateNotFound 判斷） */
export async function fetchMandate(hash: string, options: FetchOptions = {}): Promise<GatewayMandateDetail> {
  const { body, requestId } = await apiGet(`/mandates/${requireHash(hash)}`, options)
  return parseMandateDetail(body, requestId)
}

/** 404 且契約錯誤碼為 40406：Indexer 還沒有這份委託的紀錄（不是 API 位址設錯） */
export function isMandateNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.kind === 'http' && error.status === 404 && error.code === 40406
}

/** 404 且契約錯誤碼為 40407：這份委託沒有政策（或沒有該版本） */
export function isPolicyNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.kind === 'http' && error.status === 404 && error.code === 40407
}

// ── 登記與撤銷（代送）──────────────────────────────────────────────────────────

/** 線上傳遞的委託欄位：金額與時間都是十進位字串（libs/mandate.ts 的 mandateToWire） */
export type MandateWire = Record<'owner' | 'delegate' | 'maxPerLock' | 'totalCap' | 'validAfter' | 'expiresAt' | 'registerBy' | 'salt', string>

export interface MandateRelayResult {
  mandateHash: string
  /** 代送請求編號；鏈上已生效而沒有代送時為 null */
  relayId: string | null
  status: string
  txHash: string | null
  alreadyRegistered: boolean
  alreadyRevoked: boolean
  replay: boolean
}

export function parseMandateRelay(body: unknown, requestId: string | null = null): MandateRelayResult {
  const rec = check.asRecord(body, 'mandateRelay', requestId)
  const relayId = rec.relayId === null || rec.relayId === undefined ? null : rec.relayId
  if (relayId !== null && (typeof relayId !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(relayId))) check.invalid('relayId', requestId)
  return {
    mandateHash: bytes32(rec, 'mandateHash', requestId),
    relayId: relayId as string | null,
    status: check.statusString(rec.status),
    txHash: check.optTxHash(rec, 'txHash'),
    alreadyRegistered: rec.alreadyRegistered === true,
    alreadyRevoked: rec.alreadyRevoked === true,
    replay: rec.replay === true,
  }
}

/**
 * `POST /mandates/register`：Gateway 驗證欄位、時間與兩份簽名後排入代送（手續費 0）。
 * 同一份委託重送回傳同一列（冪等）；鏈上已登記時 200、relayId 為 null。CONFIRMED 不代表鏡像已更新，看 fetchMandate 的 registered。
 */
export async function registerMandate(
  body: { mandate: MandateWire; ownerSignature: string; delegateSignature: string },
  options: FetchOptions = {}
): Promise<MandateRelayResult> {
  const { body: res, requestId } = await apiPost('/mandates/register', body, options)
  return parseMandateRelay(res, requestId)
}

/**
 * `POST /mandates/revoke`：已登記或尚未登記的委託都可以撤銷；鏈上已撤銷時 200、relayId 為 null。
 * 撤銷成立後 Gateway 立即拒絕附署；撤銷前已簽發、仍在期限內的憑證仍會結算。
 */
export async function revokeMandateRequest(body: { mandate: MandateWire; ownerSignature: string }, options: FetchOptions = {}): Promise<MandateRelayResult> {
  const { body: res, requestId } = await apiPost('/mandates/revoke', body, options)
  return parseMandateRelay(res, requestId)
}

// ── 政策 ────────────────────────────────────────────────────────────────────

export interface GatewayPolicy {
  mandateHash: string
  version: number
  issuedAt: number
  policyHash: string
  /** 正規化後的政策文件（原樣；使用前要自己再正規化與重算雜湊） */
  policy: unknown
  signature: string | null
}

export function parsePolicy(body: unknown, requestId: string | null = null): GatewayPolicy {
  const rec = check.asRecord(body, 'policy', requestId)
  const version = optUnixField(rec, 'version', requestId)
  const issuedAt = optUnixField(rec, 'issuedAt', requestId)
  if (version === null || version < 1 || issuedAt === null) check.invalid('policy.version', requestId)
  if (rec.policy === null || typeof rec.policy !== 'object') check.invalid('policy.policy', requestId)
  return {
    mandateHash: bytes32(rec, 'mandateHash', requestId),
    version: version as number,
    issuedAt: issuedAt as number,
    policyHash: bytes32(rec, 'policyHash', requestId),
    policy: rec.policy,
    signature: check.optString(rec, 'signature'),
  }
}

/** 現行政策，或指定版本；沒有時 404（40407，以 isPolicyNotFound 判斷） */
export async function fetchPolicy(hash: string, version?: number, options: FetchOptions = {}): Promise<GatewayPolicy> {
  const { body, requestId } = await apiGet(`/policies/${requireHash(hash)}`, { ...options, query: version === undefined ? undefined : { version } })
  return parsePolicy(body, requestId)
}

export interface PolicyUploadResult {
  mandateHash: string
  version: number
  policyHash: string
}

/** `POST /policies`：版本必須等於現行版本加 1（40914 帶 expected）；簽名須是擁有者對 AgentPolicy 的簽名 */
export async function uploadPolicy(body: { policy: unknown; signature: string }, options: FetchOptions = {}): Promise<PolicyUploadResult> {
  const { body: res, requestId } = await apiPost('/policies', body, options)
  const rec = check.asRecord(res, 'policyUpload', requestId)
  const version = optUnixField(rec, 'version', requestId)
  if (version === null || version < 1) check.invalid('version', requestId)
  return { mandateHash: bytes32(rec, 'mandateHash', requestId), version: version as number, policyHash: bytes32(rec, 'policyHash', requestId) }
}
