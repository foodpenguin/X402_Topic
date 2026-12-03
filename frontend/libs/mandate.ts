/**
 * 支出委託（Spending Mandate）的簽名型別與雜湊（AGENT_MANDATE_PLAN_2026-12 第 3 節）。純函式，不含 React 與網路請求。
 *
 * 型別與欄位順序必須與下列各處完全一致，任一處改動都要同步並重跑跨語言向量：
 *   foundry/src/lib/X402Types.sol、Backend/src/core/eip712.js、Backend/sdk/common/types.js
 * 三個型別都用 domain A（名稱 X402，綁定 chainId 與 Vault，與 LockAuthorization 相同）；
 * `mandateHash` 是 SpendingMandate 的完整 EIP-712 digest（含 domain），也就是鏈上的委託編號。
 * 向量：Backend/test/unit/mandate-vector.test.js（與 foundry/test/X402TypesVector.t.sol 同一組輸入），
 * 前端測試見 libs/__tests__/mandate.test.mjs。
 *
 * 主控台永遠自己組出要簽的內容：代理服務回傳的委託只當作「候選欄位」，核對（verifyPreparedMandate）通過才會請錢包簽名。
 */
import { getAddress, hashTypedData, isAddress, recoverTypedDataAddress, type Hex } from 'viem'
import { t } from '@/libs/i18n'
import { x402Domain } from '@/libs/protocol'

type Address = `0x${string}`

// ── 型別（欄位順序固定）──────────────────────────────────────────────────────

export const SPENDING_MANDATE_FIELDS = [
  { name: 'owner', type: 'address' },
  { name: 'delegate', type: 'address' },
  { name: 'maxPerLock', type: 'uint256' },
  { name: 'totalCap', type: 'uint256' },
  { name: 'validAfter', type: 'uint64' },
  { name: 'expiresAt', type: 'uint64' },
  { name: 'registerBy', type: 'uint64' },
  { name: 'salt', type: 'bytes32' },
] as const

/** 擁有者簽 */
export const SPENDING_MANDATE_TYPES = { SpendingMandate: SPENDING_MANDATE_FIELDS } as const

/** 委派金鑰簽：proof of possession */
export const DELEGATE_ACCEPTANCE_TYPES = { DelegateAcceptance: [{ name: 'mandateHash', type: 'bytes32' }] } as const

/** 擁有者簽：巢狀結構，錢包會顯示委託內容（types 要把被引用的 struct 一併列出） */
export const REVOKE_MANDATE_TYPES = {
  RevokeMandate: [{ name: 'mandate', type: 'SpendingMandate' }],
  SpendingMandate: SPENDING_MANDATE_FIELDS,
} as const

/** 合約常數的鏡像（foundry Vault） */
export const MAX_MANDATE_DURATION_SEC = 30 * 24 * 3600
/** 憑證的最長有效期（Vault.MAX_MACAROON_TTL）；撤銷後這段加 REVOKE_GRACE 之內到期的憑證仍可結算 */
export const MAX_MACAROON_TTL_SEC = 3600
export const REVOKE_GRACE_SEC = 600
/** 憑證占用額度到結算期限為止：MAX_MACAROON_TTL（1 小時）＋結算期間（4 小時） */
export const CREDENTIAL_HOLD_HOURS = 5

export const UINT96_MAX = (BigInt(1) << BigInt(96)) - BigInt(1)
export const UINT64_MAX = (BigInt(1) << BigInt(64)) - BigInt(1)

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export const isBytes32 = (v: unknown): v is Hex => typeof v === 'string' && BYTES32_RE.test(v)

// ── 欄位 ────────────────────────────────────────────────────────────────────

/** 線上傳遞與畫面使用的委託欄位：金額是十進位字串（USDC 6 位小數的整數），時間是 Unix 秒 */
export interface MandateFields {
  owner: string
  delegate: string
  maxPerLock: string
  totalCap: string
  validAfter: number
  expiresAt: number
  registerBy: number
  salt: string
}

/** 非負整數：number 必須是安全整數、字串必須是不含前導 0 的十進位；否則回傳 null（不接受負數、十六進位與空白） */
function nonNeg(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v >= BigInt(0) ? v : null
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null
  if (typeof v === 'string') return /^(0|[1-9][0-9]*)$/.test(v) ? BigInt(v) : null
  return null
}

export interface MandateValues {
  owner: Address
  delegate: Address
  maxPerLock: bigint
  totalCap: bigint
  validAfter: bigint
  expiresAt: bigint
  registerBy: bigint
  salt: Hex
}

/** 欄位正規化：位址轉 EIP-55、數字轉 BigInt、salt 轉小寫；格式不對就拋出。不檢查範圍（見 validateMandateFields） */
export function normalizeMandate(m: Record<string, unknown>): MandateValues {
  if (!isBytes32(m.salt)) throw new Error(t("salt 必須是 32 bytes 的十六進位字串"))
  for (const key of ['owner', 'delegate'] as const) {
    const v = m[key]
    if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new Error(t("{0} 不是合法的地址", key))
  }
  const nums: Record<string, bigint> = {}
  for (const key of ['maxPerLock', 'totalCap', 'validAfter', 'expiresAt', 'registerBy']) {
    const n = nonNeg(m[key])
    if (n === null) throw new Error(t("{0} 必須是非負整數", key))
    nums[key] = n
  }
  return {
    owner: getAddress(m.owner as string),
    delegate: getAddress(m.delegate as string),
    maxPerLock: nums.maxPerLock,
    totalCap: nums.totalCap,
    validAfter: nums.validAfter,
    expiresAt: nums.expiresAt,
    registerBy: nums.registerBy,
    salt: (m.salt as string).toLowerCase() as Hex,
  }
}

/** 轉成線上傳遞的欄位（金額與時間都是十進位字串，與後端 `toStr` 相同，不會因 JSON 失去精度） */
export function mandateToWire(m: Record<string, unknown>): Record<'owner' | 'delegate' | 'maxPerLock' | 'totalCap' | 'validAfter' | 'expiresAt' | 'registerBy' | 'salt', string> {
  const n = normalizeMandate(m)
  return {
    owner: n.owner,
    delegate: n.delegate,
    maxPerLock: n.maxPerLock.toString(),
    totalCap: n.totalCap.toString(),
    validAfter: n.validAfter.toString(),
    expiresAt: n.expiresAt.toString(),
    registerBy: n.registerBy.toString(),
    salt: n.salt,
  }
}

// ── 欄位與時間規則（與鏈上 registerMandate 相同）─────────────────────────────

export type MandateProblem =
  | 'malformed'
  | 'owner_zero'
  | 'delegate_zero'
  | 'delegate_is_owner'
  | 'max_per_lock_zero'
  | 'total_cap_zero'
  | 'max_per_lock_too_large'
  | 'total_cap_too_large'
  | 'max_per_lock_above_total_cap'
  | 'valid_window_empty'
  | 'register_by_passed'
  | 'expired'
  | 'duration_too_long'

export type MandateCheck = { ok: true; mandate: MandateValues } | { ok: false; code: MandateProblem; message: string }

/**
 * 登記時的「欄位」規則（不含與現在時間有關的檢查）：owner、delegate 非 0 且不同；maxPerLock、totalCap 非 0、
 * 不超過 uint96 最大值、maxPerLock ≤ totalCap；validAfter < expiresAt。依鏈上檢查順序回報第一個不符的規則。
 */
export function validateMandateFields(m: unknown): MandateCheck {
  const bad = (code: MandateProblem, message: string): MandateCheck => ({ ok: false, code, message })
  if (!m || typeof m !== 'object') return bad('malformed', t("委託格式不對"))
  const rec = m as Record<string, unknown>
  for (const key of ['maxPerLock', 'totalCap', 'validAfter', 'expiresAt', 'registerBy']) {
    if (nonNeg(rec[key]) === null) return bad('malformed', t("{0} 必須是非負整數", key))
  }
  for (const key of ['validAfter', 'expiresAt', 'registerBy']) {
    if ((nonNeg(rec[key]) as bigint) > UINT64_MAX) return bad('malformed', t("{0} 超出範圍", key))
  }
  let n: MandateValues
  try {
    n = normalizeMandate(rec)
  } catch (e) {
    return bad('malformed', e instanceof Error ? e.message : t("委託格式不對"))
  }
  if (n.owner === ZERO_ADDRESS) return bad('owner_zero', t("擁有者不可為零地址"))
  if (n.delegate === ZERO_ADDRESS) return bad('delegate_zero', t("委派金鑰不可為零地址"))
  if (n.delegate === n.owner) return bad('delegate_is_owner', t("委派金鑰不可與擁有者相同"))
  if (n.maxPerLock === BigInt(0)) return bad('max_per_lock_zero', t("單張上限不可為 0"))
  if (n.totalCap === BigInt(0)) return bad('total_cap_zero', t("總額不可為 0"))
  if (n.maxPerLock > UINT96_MAX) return bad('max_per_lock_too_large', t("單張上限過大"))
  if (n.totalCap > UINT96_MAX) return bad('total_cap_too_large', t("總額過大"))
  if (n.maxPerLock > n.totalCap) return bad('max_per_lock_above_total_cap', t("單張上限不可超過總額"))
  if (n.validAfter >= n.expiresAt) return bad('valid_window_empty', t("生效時間必須早於到期時間"))
  return { ok: true, mandate: n }
}

/** 登記時與「現在」有關的規則：now ≤ registerBy；now < expiresAt；expiresAt ≤ now + 30 天（validAfter 不限制過去） */
export function checkMandateTime(m: Pick<MandateValues, 'registerBy' | 'expiresAt'>, nowSec: number): { ok: true } | { ok: false; code: MandateProblem; message: string } {
  const now = BigInt(Math.floor(nowSec))
  if (now > m.registerBy) return { ok: false, code: 'register_by_passed', message: t("登記截止時間已過") }
  if (now >= m.expiresAt) return { ok: false, code: 'expired', message: t("委託已經到期") }
  if (m.expiresAt > now + BigInt(MAX_MANDATE_DURATION_SEC)) return { ok: false, code: 'duration_too_long', message: t("到期時間超過 30 天") }
  return { ok: true }
}

// ── Typed data ──────────────────────────────────────────────────────────────

function toDomain(chainId: number, vault: string) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(t("chainId 必須是正整數"))
  if (typeof vault !== 'string' || !isAddress(vault, { strict: false })) throw new Error(t("vault 不是合法的地址"))
  return x402Domain(chainId, getAddress(vault))
}

/** 給錢包的訊息（viem 的 uint 欄位要用 BigInt） */
function mandateMessage(m: Record<string, unknown>): MandateValues {
  return normalizeMandate(m)
}

/** 委託編號 = SpendingMandate 的完整 EIP-712 digest（含 domain） */
export function mandateHash(chainId: number, vault: string, m: Record<string, unknown>): Hex {
  return hashTypedData({ domain: toDomain(chainId, vault), types: SPENDING_MANDATE_TYPES, primaryType: 'SpendingMandate', message: mandateMessage(m) })
}

/** 給擁有者錢包簽的 SpendingMandate */
export function spendingMandateTypedData(chainId: number, vault: string, m: Record<string, unknown>) {
  return { domain: toDomain(chainId, vault), types: SPENDING_MANDATE_TYPES, primaryType: 'SpendingMandate' as const, message: mandateMessage(m) }
}

/** 給擁有者錢包簽的 RevokeMandate（巢狀的 SpendingMandate，錢包會顯示委託內容） */
export function revokeMandateTypedData(chainId: number, vault: string, m: Record<string, unknown>) {
  return { domain: toDomain(chainId, vault), types: REVOKE_MANDATE_TYPES, primaryType: 'RevokeMandate' as const, message: { mandate: mandateMessage(m) } }
}

/** 委派金鑰簽的 DelegateAcceptance（只用來驗證；主控台不簽它） */
export function delegateAcceptanceTypedData(chainId: number, vault: string, hash: string) {
  if (!isBytes32(hash)) throw new Error(t("mandateHash 必須是 32 bytes 的十六進位字串"))
  return { domain: toDomain(chainId, vault), types: DELEGATE_ACCEPTANCE_TYPES, primaryType: 'DelegateAcceptance' as const, message: { mandateHash: hash.toLowerCase() as Hex } }
}

export function delegateAcceptanceDigest(chainId: number, vault: string, hash: string): Hex {
  return hashTypedData(delegateAcceptanceTypedData(chainId, vault, hash))
}

export function revokeMandateDigest(chainId: number, vault: string, m: Record<string, unknown>): Hex {
  return hashTypedData(revokeMandateTypedData(chainId, vault, m))
}

/** 還原委派簽名的簽署者（EIP-55）；簽名不合法就拋出 */
export async function recoverDelegateSigner(chainId: number, vault: string, hash: string, signature: string): Promise<string> {
  const td = delegateAcceptanceTypedData(chainId, vault, hash)
  return getAddress(await recoverTypedDataAddress({ ...td, signature: signature as Hex }))
}

// ── 核對代理服務回傳的候選委託 ───────────────────────────────────────────────

export type PreparedProblemCode =
  | 'malformed'
  | 'owner_mismatch'
  | 'request_mismatch'
  | 'fields_invalid'
  | 'time_invalid'
  | 'hash_mismatch'
  | 'delegate_signature_invalid'

export class PreparedMandateError extends Error {
  readonly code: PreparedProblemCode
  constructor(code: PreparedProblemCode, message: string) {
    super(message)
    this.name = 'PreparedMandateError'
    this.code = code
  }
}

export interface MandateRequest {
  maxPerLock: bigint
  totalCap: bigint
  validAfter: number
  expiresAt: number
  registerBy: number
}

/**
 * `POST /console/mandates/prepare` 的回應必須先通過這裡，才能請錢包簽 SpendingMandate：
 *   1. owner 是目前連線的錢包；
 *   2. 金額與時間等於使用者在表單填的（代理服務不能改動）；
 *   3. 欄位與時間符合鏈上登記規則；
 *   4. 以釘選的 chainId 與 Vault 重算的 mandateHash 等於回應的 mandateHash；
 *   5. 委派簽名（DelegateAcceptance）還原出的簽署者就是 mandate.delegate。
 * 通過時回傳正規化的委託與重算的雜湊；任何一項不符拋 PreparedMandateError，沒有簽名。
 */
export async function verifyPreparedMandate(args: {
  prepared: { mandate: Record<string, unknown>; mandateHash: string; delegateSignature: string }
  owner: string
  request: MandateRequest
  chainId: number
  vault: string
  nowSec: number
}): Promise<{ mandate: MandateValues; hash: Hex }> {
  const { prepared, owner, request, chainId, vault, nowSec } = args
  let normalized: MandateValues
  try {
    normalized = normalizeMandate(prepared.mandate)
  } catch (e) {
    throw new PreparedMandateError('malformed', e instanceof Error ? e.message : t("委託格式不對"))
  }
  if (normalized.owner.toLowerCase() !== String(owner).toLowerCase()) {
    throw new PreparedMandateError('owner_mismatch', t("代理服務回傳的擁有者不是目前的錢包。沒有簽名。"))
  }
  if (
    normalized.maxPerLock !== request.maxPerLock ||
    normalized.totalCap !== request.totalCap ||
    normalized.validAfter !== BigInt(request.validAfter) ||
    normalized.expiresAt !== BigInt(request.expiresAt) ||
    normalized.registerBy !== BigInt(request.registerBy)
  ) {
    throw new PreparedMandateError('request_mismatch', t("代理服務回傳的金額或時間與你填的不同。沒有簽名。"))
  }
  const fields = validateMandateFields(normalized)
  if (!fields.ok) throw new PreparedMandateError('fields_invalid', fields.message)
  const time = checkMandateTime(normalized, nowSec)
  if (!time.ok) throw new PreparedMandateError('time_invalid', time.message)
  const recomputed = mandateHash(chainId, vault, normalized as unknown as Record<string, unknown>)
  if (!isBytes32(prepared.mandateHash) || prepared.mandateHash.toLowerCase() !== recomputed) {
    throw new PreparedMandateError('hash_mismatch', t("代理服務回傳的委託編號與重算的不同。沒有簽名。"))
  }
  let signer: string
  try {
    signer = await recoverDelegateSigner(chainId, vault, recomputed, prepared.delegateSignature)
  } catch {
    throw new PreparedMandateError('delegate_signature_invalid', t("委派金鑰的簽名無法驗證。沒有簽名。"))
  }
  if (signer.toLowerCase() !== normalized.delegate.toLowerCase()) {
    throw new PreparedMandateError('delegate_signature_invalid', t("委派金鑰的簽名不是這把金鑰簽的。沒有簽名。"))
  }
  return { mandate: normalized, hash: recomputed }
}

// ── 表單 ────────────────────────────────────────────────────────────────────

/** 預設值：保守（總額小、期限短），見規劃第 10 節第 1 點 */
export const MANDATE_DEFAULTS = Object.freeze({ totalCapUsdc: '5', maxPerLockUsdc: '1', validDays: 7, registerByHours: 1 })

export interface MandateFormInput {
  maxPerLockUsdc: string
  totalCapUsdc: string
  validDays: string
}

export type MandateFormProblem = 'max_per_lock' | 'total_cap' | 'per_lock_above_total' | 'valid_days'

export type MandateFormResult = { ok: true; request: MandateRequest } | { ok: false; problem: MandateFormProblem }

/** 把 USDC 輸入（最多 6 位小數）轉成最小單位；不接受負數、科學記號、空字串；0 與超過 uint96 回傳 null */
export function parseMandateAmount(text: string): bigint | null {
  const value = text.trim()
  if (!/^\d{1,15}(\.\d{0,6})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  const n = BigInt(`${whole}${fraction.padEnd(6, '0')}`)
  return n > BigInt(0) && n <= UINT96_MAX ? n : null
}

/** 表單 → 請求：validAfter = 現在、registerBy = 現在 + 1 小時、到期 = 現在 + 天數（1～30 天，整數） */
export function buildMandateRequest(input: MandateFormInput, nowSec: number): MandateFormResult {
  const maxPerLock = parseMandateAmount(input.maxPerLockUsdc)
  if (maxPerLock === null) return { ok: false, problem: 'max_per_lock' }
  const totalCap = parseMandateAmount(input.totalCapUsdc)
  if (totalCap === null) return { ok: false, problem: 'total_cap' }
  if (maxPerLock > totalCap) return { ok: false, problem: 'per_lock_above_total' }
  const days = /^\d{1,2}$/.test(input.validDays.trim()) ? Number(input.validDays.trim()) : NaN
  if (!Number.isInteger(days) || days < 1 || days > 30) return { ok: false, problem: 'valid_days' }
  const now = Math.floor(nowSec)
  return {
    ok: true,
    request: { maxPerLock, totalCap, validAfter: now, expiresAt: now + days * 86_400, registerBy: now + MANDATE_DEFAULTS.registerByHours * 3600 },
  }
}

export function mandateFormProblemMessage(problem: MandateFormProblem): string {
  switch (problem) {
    case 'max_per_lock':
      return t("單張上限要大於 0，最多 6 位小數。")
    case 'total_cap':
      return t("總額要大於 0，最多 6 位小數。")
    case 'per_lock_above_total':
      return t("單張上限不可超過總額。")
    case 'valid_days':
      return t("期限要是 1 到 30 的整數天。")
  }
}

/** 低於這個 ETH 餘額（wei）就警示：撤銷、Exit 與爭議都是擁有者自己送的交易（規劃第 7 節第 2 點）。0.0005 ETH */
export const LOW_ETH_WEI = BigInt(500_000_000_000_000)

export function isLowEth(balanceWei: bigint | null | undefined): boolean {
  return typeof balanceWei === 'bigint' && balanceWei < LOW_ETH_WEI
}
