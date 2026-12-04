/**
 * 供應商商家資料（ProviderProfile）：欄位規則、表單驗證、EIP-712 typed data、digest 與簽署者還原
 * （Backend/sdk/common/providerProfile.js 的 TypeScript 移植）。純函式，不含 React 與網路請求。
 *
 * 商家資料只存在 Gateway 的資料庫（鏈上 Registry 只存端點、公鑰與質押），由供應商以 domain A（X402）簽名；
 * Gateway 不能竄改內容，但可以選擇不提供。內容是供應商自己寫的不可信文字，顯示時只當成純文字。
 * 參考單價只供參考：實際收費以供應商的 402 回應為準，協議與 Gateway 都不以它收費或限制。
 *
 * 型別與規則必須與下列各處一致，任一處改動都要同步並重跑向量：
 *   ProviderProfile   Backend/sdk/common/providerProfile.js、規格 §6.5
 * 向量：Backend/test/fixtures/provider-profile-vectors.json，前端測試見 libs/__tests__/provider-profile.test.mjs。
 *
 * 後端不修剪也不改寫文字：不合規就拒絕，簽名涵蓋的是送出的原字串。所以簽署端要先修剪（normalizeProfileForm），
 * 簽名與 POST 用同一份修剪後的字串。
 */
import { hashTypedData, recoverTypedDataAddress, getAddress, isAddress, type Hex } from 'viem'
import { t } from '@/libs/i18n'
import { USDC_DECIMALS, formatUnitsExact } from '@/libs/format'
import { x402Domain } from '@/libs/protocol'

type Address = `0x${string}`

export const PROVIDER_PROFILE_FIELDS = [
  { name: 'provider', type: 'address' },
  { name: 'name', type: 'string' },
  { name: 'description', type: 'string' },
  { name: 'refPrice', type: 'uint256' },
  { name: 'priceNote', type: 'string' },
  { name: 'website', type: 'string' },
  { name: 'version', type: 'uint256' },
  { name: 'issuedAt', type: 'uint256' },
] as const

export const PROVIDER_PROFILE_TYPES = { ProviderProfile: PROVIDER_PROFILE_FIELDS } as const

/** 欄位名稱（依型別順序）；請求本文只允許這些欄位加 signature */
export const PROFILE_FIELD_NAMES: readonly string[] = PROVIDER_PROFILE_FIELDS.map((f) => f.name)

/** refPrice 上限：1,000,000 USDC（6 位小數）。專案的編譯目標不支援 BigInt 字面值，所以用字串建立 */
export const REF_PRICE_MAX = BigInt('1000000000000')

export const PROFILE_LIMITS = Object.freeze({
  nameMax: 60,
  descriptionMax: 500,
  priceNoteMax: 200,
  websiteMax: 200,
  /** GET /providers 的 q 上限（code point） */
  queryMax: 60,
})

// 控制字元：C0（含 DEL）與 C1。"\n" 另外判斷
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/
const CONTROL_EXCEPT_LF_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/

/** 字數以 Unicode code point 計 */
export function codePointLength(s: string): number {
  return Array.from(s).length
}

/** 是否含不成對的代理碼位（無法編成 UTF-8，後端會拒絕） */
export function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
      else return true
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

export type ProfilePath = 'provider' | 'name' | 'description' | 'refPrice' | 'priceNote' | 'website' | 'version' | 'issuedAt'

/** 機器可讀的原因，與後端的 `reason` 相同 */
export interface ProfileProblem {
  path: string
  reason: string
}

export type ProfileCheck<T> = ({ ok: true } & T) | ({ ok: false } & ProfileProblem)

function bad(path: string, reason: string): { ok: false } & ProfileProblem {
  return { ok: false, path, reason }
}

interface TextRule {
  required: boolean
  max: number
  allowLf: boolean
}

/** 檢查一個字串欄位；通過回傳 null，否則回傳原因（與後端 checkText 相同的順序與原因碼） */
function checkText(path: string, v: unknown, rule: TextRule): ProfileProblem | null {
  if (typeof v !== 'string') return { path, reason: 'invalid_type' }
  if (hasUnpairedSurrogate(v)) return { path, reason: 'invalid_encoding' }
  if ((rule.allowLf ? CONTROL_EXCEPT_LF_RE : CONTROL_RE).test(v)) return { path, reason: 'control_character' }
  if (v.trim() === '') {
    if (rule.required) return { path, reason: 'empty' }
    return v.length === 0 ? null : { path, reason: 'not_trimmed' }
  }
  if (v !== v.trim()) return { path, reason: 'not_trimmed' }
  if (codePointLength(v) > rule.max) return { path, reason: 'too_long' }
  return null
}

function checkWebsite(v: unknown): ProfileProblem | null {
  const err = checkText('website', v, { required: false, max: PROFILE_LIMITS.websiteMax, allowLf: false })
  if (err) return err
  const s = v as string
  if (s === '') return null
  if (!s.startsWith('https://')) return { path: 'website', reason: 'not_https' }
  if (/\s/.test(s)) return { path: 'website', reason: 'invalid_url' }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { path: 'website', reason: 'invalid_url' }
  }
  if (u.protocol !== 'https:' || u.hostname === '') return { path: 'website', reason: 'invalid_url' }
  if (u.username !== '' || u.password !== '') return { path: 'website', reason: 'invalid_url' }
  return null
}

/** 正整數：安全整數的 number，或不含前導 0 的十進位字串；回傳 BigInt，否則 null */
function positiveInt(v: unknown): bigint | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null
  if (typeof v === 'string') return /^[1-9][0-9]{0,15}$/.test(v) ? BigInt(v) : null
  return null
}

/** 驗證後的欄位（與後端 validateProviderProfile 的輸出相同：provider 為 EIP-55、version 與 issuedAt 為 number） */
export interface ProviderProfileFields {
  provider: Address
  name: string
  description: string
  /** USDC 最小單位的十進位字串 */
  refPrice: string
  priceNote: string
  website: string
  version: number
  issuedAt: number
}

/** 輸入的欄位（priceNote 與 website 可省略，視為空字串） */
export interface ProviderProfileInput {
  provider: string
  name: string
  description: string
  refPrice: string
  priceNote?: string
  website?: string
  version: number | string
  issuedAt: number | string
}

/** 與後端 validateProviderProfile 相同的規則：文字欄位一字不改，只檢查 */
export function validateProviderProfile(fields: unknown): ProfileCheck<{ fields: ProviderProfileFields }> {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return bad('', 'invalid_type')
  const rec = fields as Record<string, unknown>
  for (const k of Object.keys(rec)) {
    if (!PROFILE_FIELD_NAMES.includes(k)) return bad(k.length > 64 ? `${k.slice(0, 64)}...` : k, 'unknown_field')
  }
  for (const k of ['provider', 'name', 'description', 'refPrice', 'version', 'issuedAt']) {
    if (rec[k] === undefined) return bad(k, 'missing_field')
  }

  const p = rec.provider
  if (typeof p !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(p)) return bad('provider', 'invalid_address')
  // 混合大小寫時驗證 EIP-55 校驗和（viem 的 isAddress 預設就是嚴格模式）
  if (!isAddress(p)) return bad('provider', 'invalid_address')
  if (/^0x0{40}$/.test(p)) return bad('provider', 'zero_address')

  const priceNote = rec.priceNote === undefined ? '' : rec.priceNote
  const website = rec.website === undefined ? '' : rec.website
  const err =
    checkText('name', rec.name, { required: true, max: PROFILE_LIMITS.nameMax, allowLf: false }) ||
    checkText('description', rec.description, { required: true, max: PROFILE_LIMITS.descriptionMax, allowLf: true }) ||
    checkText('priceNote', priceNote, { required: false, max: PROFILE_LIMITS.priceNoteMax, allowLf: true }) ||
    checkWebsite(website)
  if (err) return { ok: false, ...err }

  const refPrice = rec.refPrice
  if (typeof refPrice !== 'string' || !/^[1-9][0-9]*$/.test(refPrice)) return bad('refPrice', 'invalid_amount')
  if (refPrice.length > 13 || BigInt(refPrice) > REF_PRICE_MAX) return bad('refPrice', 'ref_price_too_large')

  const version = positiveInt(rec.version)
  if (version === null) return bad('version', 'invalid_version')
  const issuedAt = positiveInt(rec.issuedAt)
  if (issuedAt === null) return bad('issuedAt', 'invalid_issued_at')

  return {
    ok: true,
    fields: {
      provider: getAddress(p),
      name: rec.name as string,
      description: rec.description as string,
      refPrice,
      priceNote: priceNote as string,
      website: website as string,
      version: Number(version),
      issuedAt: Number(issuedAt),
    },
  }
}

export class ProviderProfileError extends Error {
  readonly path: string
  readonly reason: string
  constructor(problem: ProfileProblem) {
    super(`${problem.path || 'profile'}: ${problem.reason}`)
    this.name = 'ProviderProfileError'
    this.path = problem.path
    this.reason = problem.reason
  }
}

/** 驗證不過就拋出 ProviderProfileError；通過回傳正規化的欄位 */
export function assertProviderProfile(fields: unknown): ProviderProfileFields {
  const v = validateProviderProfile(fields)
  if (!v.ok) throw new ProviderProfileError(v)
  return v.fields
}

// ── 表單 ────────────────────────────────────────────────────────────────────

/** 表單的原始輸入（全是字串；參考單價是 USDC 的小數輸入） */
export interface ProfileFormValues {
  name: string
  description: string
  /** 參考單價（USDC，最多 6 位小數） */
  refPriceText: string
  priceNote: string
  website: string
}

export const EMPTY_PROFILE_FORM: ProfileFormValues = Object.freeze({ name: '', description: '', refPriceText: '', priceNote: '', website: '' })

export type ProfileFormKey = keyof ProfileFormValues

/** 表單欄位與後端 path 的對應（refPriceText 對應 refPrice） */
export const FORM_KEY_OF_PATH: Readonly<Record<string, ProfileFormKey>> = Object.freeze({
  name: 'name',
  description: 'description',
  refPrice: 'refPriceText',
  priceNote: 'priceNote',
  website: 'website',
})

/** 換行一律用 LF（瀏覽器的 textarea 已經是 LF，這裡處理貼上或其他來源的 CRLF、CR） */
function lf(s: string): string {
  return s.replace(/\r\n?/g, '\n')
}

/**
 * 簽名與送出前的修剪：後端拒絕前後有空白的文字（不修剪也不改寫），所以由這裡先修剪。
 * 其餘內容一字不改；control character 不在這裡拿掉，留給驗證擋下並讓使用者看到。
 */
export function normalizeProfileForm(values: ProfileFormValues): ProfileFormValues {
  return {
    name: values.name.trim(),
    description: lf(values.description).trim(),
    refPriceText: values.refPriceText.trim(),
    priceNote: lf(values.priceNote).trim(),
    website: values.website.trim(),
  }
}

/** USDC 小數輸入 → 最小單位；格式不合回傳 null（不經過浮點數；最多 6 位小數，整數部分最多 15 位） */
export function parseRefPriceInput(text: string): bigint | null {
  const value = text.trim()
  if (!/^\d{1,15}(\.\d{0,6})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  return BigInt(`${whole}${fraction.padEnd(USDC_DECIMALS, '0')}`)
}

/** 最小單位的十進位字串 → 表單的小數輸入（預填用；不補多餘的 0） */
export function refPriceToInput(refPrice: string): string {
  if (!/^\d{1,30}$/.test(refPrice)) return ''
  return formatUnitsExact(BigInt(refPrice), USDC_DECIMALS, { group: false })
}

/** 後端的商家資料 → 表單的預填值 */
export function formFromProfile(profile: { name: string; description: string; refPrice: string; priceNote: string; website: string }): ProfileFormValues {
  return {
    name: profile.name,
    description: profile.description,
    refPriceText: refPriceToInput(profile.refPrice),
    priceNote: profile.priceNote,
    website: profile.website,
  }
}

export type ProfileFormErrors = Partial<Record<ProfileFormKey, ProfileProblem>>

/** 表單的文字欄位（沒有版本與簽發時間）：通過驗證後可以直接組成簽名內容 */
export interface ProfileContent {
  name: string
  description: string
  refPrice: string
  priceNote: string
  website: string
}

/**
 * 驗證表單（先修剪）：通過時回傳修剪後的內容，否則回傳每個欄位的錯誤。
 * 規則與後端相同；參考單價另外限制小數格式，轉成最小單位後再檢查 > 0 與上限。
 */
export function validateProfileForm(values: ProfileFormValues): { ok: true; content: ProfileContent } | { ok: false; errors: ProfileFormErrors } {
  const v = normalizeProfileForm(values)
  const errors: ProfileFormErrors = {}
  const take = (key: ProfileFormKey, problem: ProfileProblem | null) => {
    if (problem) errors[key] = problem
  }
  take('name', checkText('name', v.name, { required: true, max: PROFILE_LIMITS.nameMax, allowLf: false }))
  take('description', checkText('description', v.description, { required: true, max: PROFILE_LIMITS.descriptionMax, allowLf: true }))
  take('priceNote', checkText('priceNote', v.priceNote, { required: false, max: PROFILE_LIMITS.priceNoteMax, allowLf: true }))
  take('website', checkWebsite(v.website))

  const price = parseRefPriceInput(v.refPriceText)
  if (v.refPriceText === '') errors.refPriceText = { path: 'refPrice', reason: 'empty' }
  else if (price === null || price <= BigInt(0)) errors.refPriceText = { path: 'refPrice', reason: 'invalid_amount' }
  else if (price > REF_PRICE_MAX) errors.refPriceText = { path: 'refPrice', reason: 'ref_price_too_large' }

  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    content: {
      name: v.name,
      description: v.description,
      refPrice: (price as bigint).toString(),
      priceNote: v.priceNote,
      website: v.website,
    },
  }
}

/** 欄位旁的錯誤說明（使用者看得到的句子）。reason 是後端與本檔共用的原因碼 */
export function profileProblemMessage(problem: ProfileProblem): string {
  switch (problem.reason) {
    case 'empty':
    case 'missing_field':
      return t("必填。")
    case 'too_long':
      return t("字數超過上限（最多 {0} 字）。", limitOf(problem.path))
    case 'control_character':
      return t("不可包含控制字元（跳格等）。")
    case 'invalid_encoding':
      return t("含有無法編碼的字元。")
    case 'not_trimmed':
      return t("前後不可有空白。")
    case 'not_https':
      return t("必須以 https:// 開頭。")
    case 'invalid_url':
      return t("網址格式不正確，或含有帳密與空白。")
    case 'invalid_amount':
      return t("請輸入大於 0 的金額，小數最多 6 位。")
    case 'ref_price_too_large':
      return t("不可超過 {0} USDC。", '1,000,000')
    case 'invalid_type':
      return t("格式不正確。")
    default:
      return t("內容不符合規則（{0}）。", problem.reason)
  }
}

/** 欄位的顯示名稱（後端回報的 path 或表單欄位對應的 path） */
export function profileFieldLabel(path: string): string {
  switch (path) {
    case 'name':
      return t("商家名稱")
    case 'description':
      return t("服務說明")
    case 'refPrice':
      return t("參考單價")
    case 'priceNote':
      return t("計價說明")
    case 'website':
      return t("官網")
    default:
      return path || t("商家資料")
  }
}

function limitOf(path: string): number {
  switch (path) {
    case 'name':
      return PROFILE_LIMITS.nameMax
    case 'description':
      return PROFILE_LIMITS.descriptionMax
    case 'priceNote':
      return PROFILE_LIMITS.priceNoteMax
    case 'website':
      return PROFILE_LIMITS.websiteMax
    default:
      return 0
  }
}

// ── 版本與簽發時間 ──────────────────────────────────────────────────────────

/** 下一份的版本：沒有現行資料為 1，否則恰為現行版本加 1（後端不接受跳號） */
export function nextProfileVersion(current: number | null | undefined): number {
  if (current === null || current === undefined) return 1
  if (!Number.isSafeInteger(current) || current < 1) throw new Error('invalid current profile version')
  return current + 1
}

// ── typed data ──────────────────────────────────────────────────────────────

/**
 * 給錢包簽的完整 typed data：domain A（X402，verifyingContract 是 Vault），數字欄位以 BigInt 傳給 viem。
 * 欄位不合規會拋出 ProviderProfileError（簽名前就擋下，後端一樣會拒絕）。
 */
export function providerProfileTypedData(args: { chainId: number; vault: string; fields: ProviderProfileInput }) {
  if (typeof args.chainId !== 'number' || !Number.isSafeInteger(args.chainId) || args.chainId <= 0) throw new Error('chainId must be a positive integer')
  if (!isAddress(args.vault, { strict: false })) throw new Error('vault must be an address')
  const f = assertProviderProfile(args.fields)
  return {
    domain: x402Domain(args.chainId, getAddress(args.vault)),
    types: PROVIDER_PROFILE_TYPES,
    primaryType: 'ProviderProfile' as const,
    message: {
      provider: f.provider,
      name: f.name,
      description: f.description,
      refPrice: BigInt(f.refPrice),
      priceNote: f.priceNote,
      website: f.website,
      version: BigInt(f.version),
      issuedAt: BigInt(f.issuedAt),
    },
  }
}

/** ProviderProfile 的 EIP-712 digest */
export function providerProfileDigest(args: { chainId: number; vault: string; fields: ProviderProfileInput }): Hex {
  return hashTypedData(providerProfileTypedData(args))
}

/** 還原簽署者（EIP-55 位址）；簽名或欄位不合法會拋錯 */
export async function recoverProviderProfileSigner(args: { chainId: number; vault: string; fields: ProviderProfileInput; signature: Hex }): Promise<Address> {
  return getAddress(await recoverTypedDataAddress({ ...providerProfileTypedData(args), signature: args.signature }))
}

/** 簽名是否出自 provider 本人；任何無法驗證的情況一律回傳 false，不拋錯 */
export async function verifyProviderProfile(args: { chainId: number; vault: string; fields: ProviderProfileInput; signature: string }): Promise<boolean> {
  try {
    const f = assertProviderProfile(args.fields)
    const signer = await recoverProviderProfileSigner({ ...args, fields: f, signature: args.signature as Hex })
    return signer === f.provider
  } catch {
    return false
  }
}

/** POST /providers/{address}/profile 的請求本文：數字是 JSON 整數（版本與簽發時間），參考單價是十進位字串 */
export interface ProviderProfileBody {
  provider: string
  name: string
  description: string
  refPrice: string
  priceNote: string
  website: string
  version: number
  issuedAt: number
  signature: string
}

export function buildProfileBody(fields: ProviderProfileInput, signature: string): ProviderProfileBody {
  const f = assertProviderProfile(fields)
  return { ...f, signature }
}

// ── 顯示 ────────────────────────────────────────────────────────────────────

/**
 * 官網網址能不能做成連結：與後端的 website 規則相同（小寫 https:// 開頭、≤ 200、可解析、無帳密與空白）。
 * 通過時回傳原字串與主機名；其餘（含 javascript:、http:、大寫 HTTPS://）一律 null，只顯示純文字。
 */
export function safeWebsite(value: unknown): { href: string; host: string } | null {
  if (typeof value !== 'string' || value === '') return null
  if (checkWebsite(value) !== null) return null
  try {
    return { href: value, host: new URL(value).host }
  } catch {
    return null
  }
}

/** 搜尋字串：修剪、去掉控制字元，最多 60 個 code point（超過的截斷）；空白視為沒有 */
export function normalizeSearchQuery(text: string): string {
  const cleaned = text.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').trim()
  // 不成對的代理碼位（後端拒絕）直接丟掉；以 code point 切，不會把代理對切成兩半
  const points = Array.from(cleaned).filter((p) => !(p.length === 1 && /[\ud800-\udfff]/.test(p)))
  return points.slice(0, PROFILE_LIMITS.queryMax).join('').trim()
}
