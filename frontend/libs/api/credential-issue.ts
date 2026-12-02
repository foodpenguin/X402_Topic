import { apiPost, type ApiGetOptions } from './client'
import { ApiError } from './errors'
import { fetchMeta, fetchUserBalance } from './endpoints'
import { parseAmount } from '../format'
import { signatureTimestamp } from '../protocol'
import { t } from '../i18n'

/**
 * 憑證簽發的 Gateway 端點（規格 v3 §3、Gateway_interface.yaml 的 `/auth/macaroon/prepare` 與 `/auth/macaroon`）。
 * 供待簽付款流程（libs/agent-approval-flow.ts）使用；這一層只負責傳送與解析，不持有任何金鑰，也不簽任何東西。
 *
 *   POST /auth/macaroon/prepare   Gateway 配發憑證 ID 與要簽的 LockAuthorization（無資金效果）
 *   POST /auth/macaroon           以使用者簽名簽發（圈存＋附署），回傳交給供應商的 paymentPayload
 *
 * 不重試：prepare 每次都會配發新的 ID；issue 同一份簽名重送會回傳同一個結果（replay），由呼叫端決定要不要重送。
 */

export interface PreparedAuthorization {
  macaroonUuid: string
  /** Gateway 配發的 LockAuthorization（欄位都是字串）；簽發時原樣送回 */
  lockAuthorization: Record<string, string>
  /** 在這個時間（Unix 秒，Gateway 時鐘）之前沒有完成簽發就會被取消 */
  prepareExpiresAt: number
}

export interface IssuedCredential {
  /** 憑證 UUID */
  macaroonId: string
  macaroonIdHash: string
  lockedAmount: string
  expiresAt: number
  paymentPayload: Record<string, unknown>
  replay: boolean
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const LOCK_FIELDS = ['user', 'provider', 'macaroonId', 'maxCap', 'chainId', 'expiresAt', 'nonce'] as const

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function invalid(what: string, requestId: string | null): ApiError {
  return new ApiError({ kind: 'invalid_response', requestId, message: t("Gateway 回應格式不符預期") + ` (${what})` })
}

function parseLockAuthorization(raw: unknown, requestId: string | null): Record<string, string> {
  if (!isObject(raw)) throw invalid('lockAuthorization', requestId)
  const out: Record<string, string> = {}
  for (const key of LOCK_FIELDS) {
    const v = raw[key]
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) out[key] = String(v)
    else if (typeof v === 'string' && v !== '') out[key] = v
    else throw invalid(`lockAuthorization.${key}`, requestId)
  }
  return out
}

export function parsePrepareResponse(body: unknown, requestId: string | null = null): PreparedAuthorization {
  if (!isObject(body)) throw invalid('prepare', requestId)
  const uuid = body.macaroonUuid
  if (typeof uuid !== 'string' || !UUID_RE.test(uuid)) throw invalid('macaroonUuid', requestId)
  const expiresAt = body.prepareExpiresAt
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw invalid('prepareExpiresAt', requestId)
  return { macaroonUuid: uuid.toLowerCase(), lockAuthorization: parseLockAuthorization(body.lockAuthorization, requestId), prepareExpiresAt: expiresAt }
}

export function parseIssuedResponse(body: unknown, requestId: string | null = null): IssuedCredential {
  if (!isObject(body)) throw invalid('issued', requestId)
  const uuid = body.macaroonId
  if (typeof uuid !== 'string' || !UUID_RE.test(uuid)) throw invalid('macaroonId', requestId)
  const hash = body.macaroonIdHash
  if (typeof hash !== 'string' || !BYTES32_RE.test(hash)) throw invalid('macaroonIdHash', requestId)
  const expiresAt = body.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw invalid('expiresAt', requestId)
  if (!isObject(body.paymentPayload)) throw invalid('paymentPayload', requestId)
  const locked = parseAmount(body.lockedAmount)
  if (locked === null) throw invalid('lockedAmount', requestId)
  return {
    macaroonId: uuid.toLowerCase(),
    macaroonIdHash: hash.toLowerCase(),
    lockedAmount: locked.toString(),
    expiresAt,
    paymentPayload: body.paymentPayload,
    replay: body.replay === true,
  }
}

type FetchOptions = Omit<ApiGetOptions, 'query' | 'jsonBody'>

/** `POST /auth/macaroon/prepare`。chainId 一律明確帶上（Gateway 不符時回 40016），不依賴預設值。 */
export async function prepareLockAuthorization(
  args: { userAddress: string; providerAddress: string; maxCapAmount: string; ttlSeconds: number; chainId: number },
  options: FetchOptions = {}
): Promise<PreparedAuthorization> {
  const { body, requestId } = await apiPost('/auth/macaroon/prepare', args, options)
  return parsePrepareResponse(body, requestId)
}

/** `POST /auth/macaroon`：同一份簽名重送回傳同一個結果。 */
export async function issueCredential(
  args: { lockAuthorization: Record<string, string>; userSignature: string },
  options: FetchOptions = {}
): Promise<IssuedCredential> {
  const { body, requestId } = await apiPost('/auth/macaroon', args, options)
  return parseIssuedResponse(body, requestId)
}

/** Gateway 的目前時間（Unix 秒）：以 `/meta` 的 serverTime 與取得時間校正本機時鐘；取不到 serverTime 時退回本機時鐘。 */
export async function fetchServerNowSec(options: FetchOptions = {}): Promise<number> {
  const meta = await fetchMeta(options)
  return signatureTimestamp(meta, Date.now())
}

/** 可動用餘額（最小單位）。讀不到時回傳 null（呼叫端不得當成 0）。 */
export async function fetchAvailableBalance(address: string, options: FetchOptions = {}): Promise<bigint | null> {
  try {
    const balance = await fetchUserBalance(address, options)
    return parseAmount(balance.availableBalance)
  } catch {
    return null
  }
}
