/**
 * 代理付款核准要簽的 EIP-712 型別資料。
 * 純函式，不含 React 與網路請求，可直接以 node 測試。
 *
 * 主控台以「建置時釘選的部署位址」（NEXT_PUBLIC_DEPLOYMENT：chainId、Vault）自己重建要簽的內容，
 * 不採用 Gateway `/meta` 或代理服務提供的 domain 或訊息；Gateway 回傳的 `lockAuthorization` 只用來取得
 * 由伺服器配發的 macaroonId、nonce 與期限，而且簽名前必須先通過 checkLockAuthorization。
 *
 * 型別與欄位順序必須與下列各處完全一致，任一處改動都要同步並重跑跨語言向量：
 *   LockAuthorization          foundry/src/lib/X402Types.sol、Backend/src/core/eip712.js、Backend/sdk/common/types.js
 *   SessionKey                 Backend/sdk/common/types.js（只存在於鏈下的會話協議，合約與 Gateway 都不驗證）
 *   TransferWithAuthorization  USDC（Circle FiatToken v2）、Backend/sdk/common/eip3009.js、Backend/src/gasless/index.js
 * 向量：Backend/test/fixtures/agent-typed-data-vectors.json（由 gen-agent-typed-data-vectors.js 產生），
 * 前端測試見 libs/__tests__/agent-typed-data.test.mjs。
 *
 * 金額與時間一律以 BigInt 或十進位字串處理，不經過浮點數。
 */
import { isAddress, keccak256, stringToBytes, type Hex } from 'viem'
import type { PinnedDeployment } from './config'
import { AGENT_POLICY_TYPES, POLICY_DOMAIN_NAME, POLICY_DOMAIN_VERSION } from './agent-policy'
import { REVOKE_MANDATE_TYPES, SPENDING_MANDATE_TYPES } from './mandate'
import { PROVIDER_PROFILE_TYPES } from './provider-profile'
import { AUTH_QUERY_TYPES, RECEIVE_WITH_AUTHORIZATION_TYPES, WITHDRAW_REQUEST_TYPES, x402Domain } from './protocol'

type Address = `0x${string}`
type Uint = bigint | string | number

/**
 * 原因文字（繁體中文，{0}、{1} 代入參數）。本檔刻意不用 explain()：回傳值的 `code` 才是給畫面判斷的穩定介面，
 * `reason` 是開發與除錯用的說明；畫面接上時依 `code` 以 explain() 顯示使用者看得到的句子並補英文（lang/en.ts）。
 */
function explain(text: string, ...args: (string | number)[]): string {
  return text.replace(/\{(\d+)\}/g, (match, i) => (args[Number(i)] === undefined ? match : String(args[Number(i)])))
}

// ── 部署設定 ────────────────────────────────────────────────────────────────

export interface AgentSigningContext {
  chainId: number
  vault: Address
}

/**
 * 簽名用的部署設定，只取自建置時釘選的部署位址。沒有釘選時回傳 null：主控台不能在沒有釘選的情況下
 * 簽代理付款（沒有獨立於 Gateway 的 Vault 位址可以核對）。
 */
export function agentSigningContext(pin: Pick<PinnedDeployment, 'chainId' | 'vault'> | null | undefined): AgentSigningContext | null {
  if (!pin || !Number.isSafeInteger(pin.chainId) || pin.chainId <= 0 || !isAddress(pin.vault, { strict: false })) return null
  return { chainId: pin.chainId, vault: pin.vault as Address }
}

// ── 型別（欄位順序固定）──────────────────────────────────────────────────────

export const LOCK_AUTHORIZATION_TYPES = {
  LockAuthorization: [
    { name: 'user', type: 'address' },
    { name: 'provider', type: 'address' },
    { name: 'macaroonId', type: 'bytes32' },
    { name: 'maxCap', type: 'uint256' },
    { name: 'chainId', type: 'uint256' },
    { name: 'expiresAt', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const

export const SESSION_KEY_TYPES = {
  SessionKey: [
    { name: 'macaroonId', type: 'bytes32' },
    { name: 'sessionKey', type: 'address' },
    { name: 'expiresAt', type: 'uint256' },
  ],
} as const

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const DECIMAL_RE = /^\d{1,78}$/
const UINT256_MAX = (BigInt(1) << BigInt(256)) - BigInt(1)

/** 十進位字串、整數或 BigInt → uint256；格式錯誤或超出範圍時拋出（不接受負數、小數、科學記號）。 */
function toUint(value: Uint, label: string): bigint {
  let n: bigint
  if (typeof value === 'bigint') n = value
  else if (typeof value === 'number' && Number.isSafeInteger(value)) n = BigInt(value)
  else if (typeof value === 'string' && DECIMAL_RE.test(value)) n = BigInt(value)
  else throw new Error(explain("{0} 不是合法的整數", label))
  if (n < BigInt(0) || n > UINT256_MAX) throw new Error(explain("{0} 超出 uint256 範圍", label))
  return n
}

/** domain 的 chainId 必須是數字（Gateway 回傳的訊息欄位是字串，混用會讓錢包簽出另一個 domain） */
function toChainId(value: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(explain("chainId 必須是正整數"))
  return value
}

function toAddress(value: string, label: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) throw new Error(explain("{0} 不是合法的地址", label))
  return value as Address
}

function toBytes32(value: string, label: string): Hex {
  if (typeof value !== 'string' || !BYTES32_RE.test(value)) throw new Error(explain("{0} 必須是 32 bytes 的十六進位字串", label))
  return value.toLowerCase() as Hex
}

/** PostgreSQL UUID ↔ bytes32：keccak256(utf8(小寫 uuid))（與 Backend/src/core/eip712.js 的 macaroonIdToBytes32 相同，規則不可更動）。 */
export function macaroonIdToBytes32(uuid: string): Hex {
  return keccak256(stringToBytes(String(uuid).toLowerCase()))
}

// ── Typed data 建構 ─────────────────────────────────────────────────────────

/**
 * 憑證的圈存授權（domain A：X402，verifyingContract 是 Vault）。
 * message.chainId 與 domain.chainId 一律取同一個值：Vault 驗證時兩者必須是部署鏈。
 */
export function lockAuthorizationTypedData(args: {
  chainId: number
  vault: string
  user: string
  provider: string
  macaroonId: string
  maxCap: Uint
  expiresAt: Uint
  nonce: Uint
}) {
  const chainId = toChainId(args.chainId)
  return {
    domain: x402Domain(chainId, toAddress(args.vault, 'vault')),
    types: LOCK_AUTHORIZATION_TYPES,
    primaryType: 'LockAuthorization' as const,
    message: {
      user: toAddress(args.user, 'user'),
      provider: toAddress(args.provider, 'provider'),
      macaroonId: toBytes32(args.macaroonId, 'macaroonId'),
      maxCap: toUint(args.maxCap, 'maxCap'),
      chainId: BigInt(chainId),
      expiresAt: toUint(args.expiresAt, 'expiresAt'),
      nonce: toUint(args.nonce, 'nonce'),
    },
  }
}

/** 會話授權（鏈下；與 LockAuthorization 共用 domain，型別名稱不同，簽名不能互相冒用）。 */
export function sessionKeyTypedData(args: { chainId: number; vault: string; macaroonId: string; sessionKey: string; expiresAt: Uint }) {
  return {
    domain: x402Domain(toChainId(args.chainId), toAddress(args.vault, 'vault')),
    types: SESSION_KEY_TYPES,
    primaryType: 'SessionKey' as const,
    message: {
      macaroonId: toBytes32(args.macaroonId, 'macaroonId'),
      sessionKey: toAddress(args.sessionKey, 'sessionKey'),
      expiresAt: toUint(args.expiresAt, 'expiresAt'),
    },
  }
}

/**
 * x402 `exact`：USDC 的 EIP-3009 TransferWithAuthorization（domain 是 USDC 自己的）。
 * 款項直接從付款人錢包轉給收款方，不經過 Vault，也沒有 Exit 與爭議保障。
 * usdcDomain 應先以鏈上的 DOMAIN_SEPARATOR 核對（protocol.ts 的 usdcDomainMatches）。
 */
export function transferWithAuthorizationTypedData(args: {
  usdcDomain: { name: string; version: string; chainId: number; verifyingContract: string }
  from: string
  to: string
  value: Uint
  validAfter: Uint
  validBefore: Uint
  nonce: string
}) {
  return {
    domain: {
      name: args.usdcDomain.name,
      version: args.usdcDomain.version,
      chainId: toChainId(args.usdcDomain.chainId),
      verifyingContract: toAddress(args.usdcDomain.verifyingContract, 'verifyingContract'),
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization' as const,
    message: {
      from: toAddress(args.from, 'from'),
      to: toAddress(args.to, 'to'),
      value: toUint(args.value, 'value'),
      validAfter: toUint(args.validAfter, 'validAfter'),
      validBefore: toUint(args.validBefore, 'validBefore'),
      nonce: toBytes32(args.nonce, 'nonce'),
    },
  }
}

// ── 核對 Gateway 回傳的 lockAuthorization ────────────────────────────────────

/** Vault.MAX_MACAROON_TTL 與 Gateway 的 MACAROON_MAX_TTL／minTtlSeconds（issuanceService.prepare 的 ttlSeconds 範圍） */
export const MIN_MACAROON_TTL_SEC = 60
export const MAX_MACAROON_TTL_SEC = 3600
/** Gateway 的 PREPARED 逾時（MACAROON_PREPARE_TTL 預設 120 秒）：expiresAt 從 prepare 當下起算，之後才抵達主控台，所以允許的落後量與它相同 */
export const LOCK_EXPIRY_LAG_SEC = 120
/** 伺服器時間估計的誤差餘裕 */
export const LOCK_EXPIRY_SKEW_SEC = 15

export type LockAuthorizationProblemCode =
  | 'malformed'
  | 'invalid_expectation'
  | 'user_mismatch'
  | 'provider_mismatch'
  | 'max_cap_mismatch'
  | 'chain_mismatch'
  | 'macaroon_id_mismatch'
  | 'expires_too_early'
  | 'expires_too_late'

export type CheckResult<C extends string> = { ok: true } | { ok: false; code: C; reason: string }

export interface ExpectedLockAuthorization {
  user: string
  provider: string
  /** 主控台顯示給擁有者並要求核准的上限（USDC 最小單位） */
  maxCap: bigint
  /** 建置時釘選的部署鏈 */
  chainId: number
  /** 向 /auth/macaroon/prepare 要求的有效期（秒） */
  ttlSeconds: number
  /** prepare 回應的 macaroonUuid；有給時核對 macaroonId = keccak256(utf8(uuid)) */
  macaroonUuid?: string
}

const sameAddress = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase()

function uintOf(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= BigInt(0) ? value : null
  if (typeof value === 'string' && DECIMAL_RE.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return null
}

/**
 * 核對 `/auth/macaroon/prepare` 回傳的 lockAuthorization 與主控台預期一致，才可以請擁有者簽名。
 * 回傳具體的不一致原因（第一個發現的問題）；通過時 { ok: true }。
 *
 * expiresAt 的上下限以伺服器時間計算（serverNowSec 來自 `/meta` 的 serverTime，不用電腦時鐘）：
 *   Gateway 在 prepare 當下設 expiresAt = 當時 + ttlSeconds，主控台收到時已過了 0～lagSec 秒，
 *   所以 expiresAt ∈ [serverNow + ttl − lagSec − skewSec，serverNow + ttl + skewSec]。
 *   上限擋下被竄改成較長有效期的授權；下限擋下期限已所剩無幾（簽了也來不及簽發）的授權。
 */
export function checkLockAuthorization(
  returned: unknown,
  expected: ExpectedLockAuthorization,
  serverNowSec: number,
  options: { lagSec?: number; skewSec?: number } = {}
): CheckResult<LockAuthorizationProblemCode> {
  const fail = (code: LockAuthorizationProblemCode, reason: string): CheckResult<LockAuthorizationProblemCode> => ({ ok: false, code, reason })
  const ttl = expected.ttlSeconds
  if (!Number.isInteger(ttl) || ttl < MIN_MACAROON_TTL_SEC || ttl > MAX_MACAROON_TTL_SEC) {
    return fail('invalid_expectation', explain("預期的有效期必須是 {0}～{1} 秒的整數。", MIN_MACAROON_TTL_SEC, MAX_MACAROON_TTL_SEC))
  }
  if (!Number.isFinite(serverNowSec) || serverNowSec <= 0) return fail('invalid_expectation', explain("沒有可用的伺服器時間，無法核對有效期。"))
  if (typeof expected.maxCap !== 'bigint' || expected.maxCap <= BigInt(0)) return fail('invalid_expectation', explain("預期的圈存上限必須大於 0。"))

  const rec = (returned ?? null) as Record<string, unknown> | null
  if (!rec || typeof rec !== 'object') return fail('malformed', explain("Gateway 回傳的授權格式不對。"))

  if (!sameAddress(rec.user, expected.user)) return fail('user_mismatch', explain("授權的使用者不是目前的錢包。"))
  if (!sameAddress(rec.provider, expected.provider)) return fail('provider_mismatch', explain("授權的供應商與你核准的不同。"))

  const maxCap = uintOf(rec.maxCap)
  if (maxCap === null) return fail('malformed', explain("授權的圈存上限格式不對。"))
  if (maxCap !== expected.maxCap) return fail('max_cap_mismatch', explain("授權的圈存上限（{0}）與你核准的（{1}）不同。", maxCap.toString(), expected.maxCap.toString()))

  const chainId = uintOf(rec.chainId)
  if (chainId === null) return fail('malformed', explain("授權的 chainId 格式不對。"))
  if (chainId !== BigInt(expected.chainId)) return fail('chain_mismatch', explain("授權的 chainId（{0}）不是部署鏈（{1}）。", chainId.toString(), expected.chainId))

  if (typeof rec.macaroonId !== 'string' || !BYTES32_RE.test(rec.macaroonId)) return fail('malformed', explain("授權的 macaroonId 格式不對。"))
  if (expected.macaroonUuid !== undefined && macaroonIdToBytes32(expected.macaroonUuid) !== rec.macaroonId.toLowerCase()) {
    return fail('macaroon_id_mismatch', explain("授權的 macaroonId 與 Gateway 配發的憑證編號不符。"))
  }

  const nonce = uintOf(rec.nonce)
  if (nonce === null) return fail('malformed', explain("授權的 nonce 格式不對。"))
  const expiresAt = uintOf(rec.expiresAt)
  if (expiresAt === null) return fail('malformed', explain("授權的 expiresAt 格式不對。"))

  const lag = options.lagSec ?? LOCK_EXPIRY_LAG_SEC
  const skew = options.skewSec ?? LOCK_EXPIRY_SKEW_SEC
  const earliest = BigInt(Math.floor(serverNowSec + ttl - lag - skew))
  const latest = BigInt(Math.ceil(serverNowSec + ttl + skew))
  if (expiresAt > latest) {
    return fail('expires_too_late', explain("授權的有效期比你要求的長（到期時間比預期晚 {0} 秒）。", (expiresAt - latest).toString()))
  }
  if (expiresAt < earliest) {
    return fail('expires_too_early', explain("授權的有效期比你要求的短（到期時間比預期早 {0} 秒）。", (earliest - expiresAt).toString()))
  }
  return { ok: true }
}

// ── 核對 SessionKey 授權 ─────────────────────────────────────────────────────

export type SessionKeyProblemCode =
  | 'malformed'
  | 'wrong_credential'
  | 'invalid_session_key'
  | 'expires_after_credential'
  | 'expired'

/**
 * 會話授權只能對這張憑證簽，而且不得比憑證的期限更晚到期。
 * grant 是主控台要簽的內容；credential 是這個流程剛簽發的憑證（macaroonId 為 bytes32、期限為 Unix 秒）。
 * 有給 nowSec（伺服器時間）時，另外要求 grant 還沒過期。
 */
export function checkSessionKeyGrant(
  grant: unknown,
  credential: { macaroonId: string; expiresAt: Uint },
  nowSec?: number
): CheckResult<SessionKeyProblemCode> {
  const fail = (code: SessionKeyProblemCode, reason: string): CheckResult<SessionKeyProblemCode> => ({ ok: false, code, reason })
  const rec = (grant ?? null) as Record<string, unknown> | null
  if (!rec || typeof rec !== 'object') return fail('malformed', explain("會話授權的格式不對。"))
  if (typeof rec.macaroonId !== 'string' || !BYTES32_RE.test(rec.macaroonId)) return fail('malformed', explain("會話授權的 macaroonId 格式不對。"))
  if (typeof credential.macaroonId !== 'string' || !BYTES32_RE.test(credential.macaroonId)) return fail('malformed', explain("憑證的 macaroonId 格式不對。"))
  if (rec.macaroonId.toLowerCase() !== credential.macaroonId.toLowerCase()) {
    return fail('wrong_credential', explain("會話授權綁定的不是這張憑證。"))
  }
  if (typeof rec.sessionKey !== 'string' || !isAddress(rec.sessionKey, { strict: false }) || /^0x0{40}$/.test(rec.sessionKey)) {
    return fail('invalid_session_key', explain("會話金鑰地址不合法。"))
  }
  const expiresAt = uintOf(rec.expiresAt)
  const credentialExpiresAt = uintOf(credential.expiresAt)
  if (expiresAt === null) return fail('malformed', explain("會話授權的 expiresAt 格式不對。"))
  if (credentialExpiresAt === null) return fail('malformed', explain("憑證的期限格式不對。"))
  if (expiresAt > credentialExpiresAt) return fail('expires_after_credential', explain("會話授權的期限晚於憑證的期限。"))
  if (nowSec !== undefined && expiresAt <= BigInt(Math.floor(nowSec))) return fail('expired', explain("會話授權已經過期。"))
  return { ok: true }
}

// ── 簽名型別白名單──────────────────────────────────────────

/**
 * 主控台允許請求錢包簽名的 EIP-712 型別，每個型別對應固定的欄位定義。不在表內的（例如 Permit）一律拒絕。
 * 這是誠實營運方對使用者的承諾，也是被入侵時最小的防線；外部錢包的使用者仍要自己看清楚錢包顯示的內容。
 *
 * 既有頁面實際使用的簽名型別（2026-12-02 grep 前端所有 signTypedData）：
 *   ReceiveWithAuthorization   js/components/deposit/GaslessDeposit.tsx、js/components/deposit/CrossChainGaslessForm.tsx
 *   WithdrawRequest            js/components/withdraw/WithdrawView.tsx
 *   AuthQuery                  libs/hooks/useAuthQuery.ts
 *   ProviderProfile            js/components/provider-dashboard/ProviderProfileCard.tsx、ProviderSettingsView.tsx（供應商商家資料，domain A）
 * 其餘合約交易（入金、爭議保證金的 approve 等）不是 typed data，不在此列。
 */
export const ALLOWED_TYPED_DATA = {
  // 代理付款核准（本檔）
  LockAuthorization: { fields: LOCK_AUTHORIZATION_TYPES.LockAuthorization, domain: 'x402' },
  SessionKey: { fields: SESSION_KEY_TYPES.SessionKey, domain: 'x402' },
  TransferWithAuthorization: { fields: TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization, domain: 'usdc' },
  // 既有頁面
  AuthQuery: { fields: AUTH_QUERY_TYPES.AuthQuery, domain: 'x402' },
  WithdrawRequest: { fields: WITHDRAW_REQUEST_TYPES.WithdrawRequest, domain: 'x402' },
  ReceiveWithAuthorization: { fields: RECEIVE_WITH_AUTHORIZATION_TYPES.ReceiveWithAuthorization, domain: 'usdc' },
  // 供應商商家資料（鏈下，由供應商簽名；Gateway 驗證後保存，合約不驗證）
  ProviderProfile: { fields: PROVIDER_PROFILE_TYPES.ProviderProfile, domain: 'x402' },
  // 支出委託：只在擁有者的外部錢包簽，內容一律由主控台自己組出，不採用代理服務提供的 typed data
  //   SpendingMandate、RevokeMandate  domain A（X402）；RevokeMandate 的 types 另含巢狀的 SpendingMandate（欄位必須與規格相同）
  //   AgentPolicy                     domain「Settle402 Agent」（綁定部署鏈與 Vault）
  // DelegateAcceptance 是委派金鑰簽的，主控台不簽它，所以不在白名單內。
  SpendingMandate: { fields: SPENDING_MANDATE_TYPES.SpendingMandate, domain: 'x402' },
  RevokeMandate: { fields: REVOKE_MANDATE_TYPES.RevokeMandate, domain: 'x402', nested: { SpendingMandate: REVOKE_MANDATE_TYPES.SpendingMandate } },
  AgentPolicy: { fields: AGENT_POLICY_TYPES.AgentPolicy, domain: 'agent' },
} as const

type FieldDef = { name: string; type: string }

export type AllowedPrimaryType = keyof typeof ALLOWED_TYPED_DATA

/** 允許請求的 primaryType 清單（順序固定，供測試與介面顯示） */
export const ALLOWED_PRIMARY_TYPES = Object.keys(ALLOWED_TYPED_DATA) as AllowedPrimaryType[]

export class TypedDataNotAllowedError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TypedDataNotAllowedError'
    this.code = code
  }
}

export interface TypedDataExpectation {
  /** 部署鏈；有給時所有型別的 domain.chainId 都必須相等 */
  chainId?: number
  /** 建置時釘選的 Vault；有給時 X402 domain 的 verifyingContract 必須相等 */
  vault?: string
  /** 部署鏈上的 USDC；有給時 USDC domain 的 verifyingContract 必須相等 */
  usdc?: string
}

/**
 * 簽名前的最後一道檢查：primaryType 必須在白名單內，欄位定義必須與規格完全相同（名稱、型別、順序），
 * types 不得夾帶其他型別，domain 必須符合該型別的預期。通過時回傳型別資料本身；不通過時拋出 TypedDataNotAllowedError。
 * 本函式只檢查結構，不檢查訊息內容（金額、收款方等由各流程自己核對並顯示給使用者）。
 */
export function assertAllowedTypedData<T extends { domain?: unknown; types?: unknown; primaryType?: unknown; message?: unknown }>(
  td: T,
  expect: TypedDataExpectation = {}
): T {
  const reject = (code: string, message: string): never => {
    throw new TypedDataNotAllowedError(code, message)
  }
  if (!td || typeof td !== 'object') return reject('malformed', explain("簽名請求的格式不對。"))
  const primaryType = td.primaryType
  if (typeof primaryType !== 'string' || !(ALLOWED_PRIMARY_TYPES as string[]).includes(primaryType)) {
    return reject('type_not_allowed', explain("不允許簽署 {0}：主控台只會請求固定清單內的簽名型別。", String(primaryType)))
  }
  const spec = ALLOWED_TYPED_DATA[primaryType as AllowedPrimaryType]

  const types = td.types
  if (!types || typeof types !== 'object') return reject('malformed', explain("簽名請求缺少型別定義。"))
  // 巢狀型別：只有規格明列的（RevokeMandate 的 SpendingMandate）可以出現，而且欄位必須與規格相同
  const nested = (spec as { nested?: Record<string, readonly FieldDef[]> }).nested ?? {}
  for (const key of Object.keys(types)) {
    // EIP712Domain 由錢包依 domain 補上；其他型別一律不允許
    if (key !== primaryType && key !== 'EIP712Domain' && !Object.prototype.hasOwnProperty.call(nested, key)) {
      return reject('extra_type', explain("簽名請求夾帶了不允許的型別 {0}。", key))
    }
  }
  const sameFields = (fields: unknown, canonical: readonly FieldDef[]): boolean =>
    Array.isArray(fields) &&
    fields.length === canonical.length &&
    fields.every((f, i) => f && typeof f === 'object' && f.name === canonical[i].name && f.type === canonical[i].type)
  if (!sameFields((types as Record<string, unknown>)[primaryType], spec.fields as readonly FieldDef[])) {
    return reject('fields_mismatch', explain("{0} 的欄位定義與規格不同。", primaryType))
  }
  // 規格要求的巢狀型別必須存在（缺少時錢包無法編碼，也不能讓內容少一段）
  for (const [name, canonical] of Object.entries(nested)) {
    if (!sameFields((types as Record<string, unknown>)[name], canonical)) return reject('fields_mismatch', explain("{0} 的欄位定義與規格不同。", name))
  }

  const domain = td.domain as Record<string, unknown> | undefined
  if (!domain || typeof domain !== 'object') return reject('malformed', explain("簽名請求缺少 domain。"))
  if (typeof domain.verifyingContract !== 'string' || !isAddress(domain.verifyingContract, { strict: false })) {
    return reject('domain_mismatch', explain("簽名請求的 domain 沒有合法的 verifyingContract。"))
  }
  if (typeof domain.chainId !== 'number' || !Number.isSafeInteger(domain.chainId)) return reject('domain_mismatch', explain("簽名請求的 domain 沒有合法的 chainId。"))
  if (spec.domain === 'x402' && (domain.name !== 'X402' || domain.version !== '1')) {
    return reject('domain_mismatch', explain("{0} 必須使用 X402 domain。", primaryType))
  }
  if (spec.domain === 'agent' && (domain.name !== POLICY_DOMAIN_NAME || domain.version !== POLICY_DOMAIN_VERSION)) {
    return reject('domain_mismatch', explain("{0} 必須使用 Settle402 Agent domain。", primaryType))
  }
  if (spec.domain === 'usdc' && (domain.name === 'X402' || domain.name === POLICY_DOMAIN_NAME)) {
    return reject('domain_mismatch', explain("{0} 必須使用 USDC 的 domain。", primaryType))
  }
  if (expect.chainId !== undefined && domain.chainId !== expect.chainId) {
    return reject('domain_mismatch', explain("簽名請求的 chainId（{0}）不是部署鏈（{1}）。", domain.chainId, expect.chainId))
  }
  // X402 與 Settle402 Agent 的 domain 都綁定 Vault；USDC 的 domain 綁定 USDC
  const pinned = spec.domain === 'usdc' ? expect.usdc : expect.vault
  if (pinned !== undefined && domain.verifyingContract.toLowerCase() !== pinned.toLowerCase()) {
    return reject('domain_mismatch', explain("簽名請求的 verifyingContract（{0}）不是預期的合約（{1}）。", domain.verifyingContract, pinned))
  }
  return td
}
