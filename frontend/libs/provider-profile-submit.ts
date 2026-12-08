/**
 * 商家資料的送出：已簽好的資料（草稿）的本機保存、送出結果的分類，以及「重新送出」的規則。純邏輯，不含 React。
 *
 * 為什麼要保存草稿：新註冊的流程是「簽商家資料 → 送註冊交易 → 交易確認後 POST 給 Gateway」。
 * 交易已經上鏈（質押已鎖定）之後，POST 可能因網路、逾時、限流或 Gateway 暫時讀不到鏈而失敗；
 * 這時不能叫使用者重簽（甚至重送交易），所以簽好的資料先存起來，使用者按「重新送出」原樣再送。
 * 簽名涵蓋的是送出的原字串，因此草稿存的就是簽名當下的欄位，不重新組裝。
 *
 * 草稿只在這個瀏覽器：存 localStorage（鍵含 chainId 與位址；7 天過期，格式不對就丟掉），存取一律包 try/catch；
 * 儲存空間不能用時退回記憶體（同一個分頁內仍可重送）。內容是供應商打算公開的資料加簽名，沒有任何秘密。
 *
 * 結果分類（classifySubmitError）：
 *   retry    網路、逾時、429、5xx、Gateway 暫時讀不到鏈／還沒看到註冊：資料沒問題，原樣重送（草稿保留）
 *   version  409：版本不是現行版本加 1，要依 `expected` 重新簽名（草稿作廢，表單保留）
 *   resign   簽名無效、issuedAt 超前太多：要重新簽名（草稿作廢）
 *   invalid  400 內容不合規（`path`、`reason`）：要修改欄位後重新簽名（草稿作廢）
 * 重送時若得到 409，先確認 Gateway 現行的商家資料是不是同一份：是的話代表前一次其實已被接受
 * （回應遺失或逾時），當成成功，不要求重簽。「同一份」比對內容（版本、簽發時間與所有欄位），不比對簽名字串：
 * Gateway 存的是正規化後的簽名（65 bytes、v = 27/28、小寫），錢包回傳的可能是 v = 0/1 或 64 bytes 的 EIP-2098，
 * 字串不同不代表資料不同；Gateway 收件時已驗證簽名者就是供應商本人，內容相同即可確定是同一份。
 */
import type { ApiError } from '@/libs/api/errors'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { clearStored, readStored, writeStored } from '@/libs/pending-store'
import type { KeyValueStorage } from '@/libs/pending-withdraw'
import type { MerchantProfile } from '@/libs/api/types'
import { buildProfileBody, nextProfileVersion, validateProviderProfile, type ProviderProfileBody, type ProviderProfileFields } from '@/libs/provider-profile'
import { t } from '@/libs/i18n'

// ── 草稿 ────────────────────────────────────────────────────────────────────

/** 簽好、尚未被 Gateway 接受的商家資料 */
export interface ProfileDraft {
  chainId: number
  /** EIP-55 */
  address: string
  /** 簽名當下的欄位（已修剪、已驗證） */
  fields: ProviderProfileFields
  signature: string
}

export function draftKey(chainId: number, address: string): string {
  return `settle402:provider-profile-draft:${chainId}:${address.toLowerCase()}`
}

const SIGNATURE_RE = /^0x([0-9a-fA-F]{130}|[0-9a-fA-F]{128})$/

/** 讀回來的內容必須通過與後端相同的欄位規則、屬於這個鏈與位址，否則丟掉 */
function validateDraft(chainId: number, address: string): (value: unknown) => ProfileDraft | null {
  return (value) => {
    if (value === null || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    if (v.chainId !== chainId || typeof v.address !== 'string' || v.address.toLowerCase() !== address.toLowerCase()) return null
    if (typeof v.signature !== 'string' || !SIGNATURE_RE.test(v.signature)) return null
    const checked = validateProviderProfile(v.fields)
    if (!checked.ok || checked.fields.provider.toLowerCase() !== address.toLowerCase()) return null
    return { chainId, address: checked.fields.provider, fields: checked.fields, signature: v.signature }
  }
}

/** 儲存空間不能用（或寫入失敗）時的後備：只活在這個分頁內 */
const memory = new Map<string, ProfileDraft>()

export interface DraftStoreOptions {
  storage?: KeyValueStorage | null
  now?: () => number
}

export function saveDraft(draft: ProfileDraft, opts: DraftStoreOptions = {}): void {
  const key = draftKey(draft.chainId, draft.address)
  memory.set(key, draft)
  writeStored(key, draft, opts)
}

export function loadDraft(chainId: number, address: string, opts: DraftStoreOptions = {}): ProfileDraft | null {
  const key = draftKey(chainId, address)
  const stored = readStored(key, { validate: validateDraft(chainId, address), legacyStorage: null, ...opts })
  if (stored) return stored
  const fallback = memory.get(key)
  return fallback ?? null
}

export function clearDraft(chainId: number, address: string, opts: Pick<DraftStoreOptions, 'storage'> = {}): void {
  const key = draftKey(chainId, address)
  memory.delete(key)
  clearStored(key, { legacyStorage: null, ...opts })
}

// ── 結果分類 ────────────────────────────────────────────────────────────────

export type SubmitFailure =
  | { kind: 'retry'; message: string }
  | { kind: 'version'; expected: number | null; message: string }
  | { kind: 'resign'; message: string }
  | { kind: 'invalid'; path: string; reason: string; message: string }

/** Gateway 的錯誤碼（Backend/docs/Gateway_interface.yaml 的 POST /providers/{address}/profile） */
export const PROFILE_ERROR_CODES = Object.freeze({ invalidProfile: 40001, badSignature: 40013, issuedInFuture: 40060, notRegistered: 40402, versionMismatch: 40914 })

/** 把送出時拋出的錯誤分類。判斷依據是 HTTP 狀態、錯誤碼與 `path`／`reason`／`expected`，不看 Gateway 的自由文字 */
export function classifySubmitError(error: unknown): SubmitFailure {
  const e: ApiError = toApiError(error)
  if (e.kind !== 'http') return { kind: 'retry', message: describeApiError(e) }
  const status = e.status ?? 0
  if (status === 409 || e.code === PROFILE_ERROR_CODES.versionMismatch) {
    const expected = e.expected
    return {
      kind: 'version',
      expected,
      message:
        expected !== null
          ? t("Gateway 上的商家資料版本已經更新，這一版要用版本 {0} 重新簽名。", expected)
          : t("Gateway 上的商家資料版本已經更新，請重新簽名。"),
    }
  }
  if (e.code === PROFILE_ERROR_CODES.badSignature) return { kind: 'resign', message: t("Gateway 無法確認這份簽名出自這個錢包，請重新簽名。") }
  if (e.code === PROFILE_ERROR_CODES.issuedInFuture) return { kind: 'resign', message: t("簽名的時間比 Gateway 的時間晚太多，請確認電腦時間後重新簽名。") }
  if (status === 400) {
    return { kind: 'invalid', path: e.path ?? '', reason: e.reason ?? '', message: t("Gateway 拒絕了這份資料，請修改後重新簽名。") }
  }
  // 429、5xx（含 Gateway 讀不到鏈上 Registry 的 503）、404 尚未看到註冊：資料沒問題，稍後原樣再送
  if (e.code === PROFILE_ERROR_CODES.notRegistered) return { kind: 'retry', message: t("Gateway 還沒有確認這個地址已註冊，稍後再試。") }
  return { kind: 'retry', message: describeApiError(e) }
}

// ── 送出 ────────────────────────────────────────────────────────────────────

/** 比對用的現行資料：只需要內容，不需要簽名 */
export type CurrentProfileContent = Pick<MerchantProfile, 'version' | 'issuedAt' | 'name' | 'description' | 'refPrice' | 'priceNote' | 'website'>

export interface SubmitDeps {
  post: (address: string, body: ProviderProfileBody) => Promise<unknown>
  /** 讀 Gateway 現行的商家資料；沒有為 null */
  fetchCurrent: (address: string) => Promise<CurrentProfileContent | null>
}

/** Gateway 現行的資料與這份草稿的內容是否完全相同（版本、簽發時間、五個內容欄位；不比對簽名字串） */
export function sameProfileContent(fields: ProviderProfileFields, current: CurrentProfileContent): boolean {
  return (
    current.version === fields.version &&
    current.issuedAt === fields.issuedAt &&
    current.name === fields.name &&
    current.description === fields.description &&
    current.refPrice === fields.refPrice &&
    current.priceNote === fields.priceNote &&
    current.website === fields.website
  )
}

/** 讀不到 Gateway 現行的商家資料版本：不猜版本，呼叫端停止並讓使用者重試（這時還沒簽名，也沒送出任何交易） */
export class ProfileVersionLookupError extends Error {
  readonly original: unknown
  constructor(original: unknown) {
    super(t("無法讀取 Gateway 上現行的商家資料版本，所以沒有簽名，也沒有送出任何交易。{0} 請稍後重試。", describeApiError(toApiError(original))))
    this.name = 'ProfileVersionLookupError'
    this.original = original
  }
}

/**
 * 下一份要簽的版本：Gateway 現行版本加 1（沒有資料為 1），且不低於 Gateway 在 409 回報過的應送版本。
 * 查詢失敗（網路、5xx、格式不符）拋 ProfileVersionLookupError，不回傳猜測的版本。
 */
export async function resolveNextVersion(
  fetchCurrent: (address: string) => Promise<{ version: number } | null>,
  address: string,
  hint: number | null = null
): Promise<number> {
  let current: { version: number } | null
  try {
    current = await fetchCurrent(address)
  } catch (error) {
    throw new ProfileVersionLookupError(error)
  }
  return Math.max(nextProfileVersion(current?.version), hint ?? 1)
}

export type SubmitResult = { ok: true; alreadyAccepted: boolean } | { ok: false; failure: SubmitFailure }

/**
 * 送出一份草稿。成功（或 409 後確認 Gateway 現行的就是這份）回傳 ok；失敗回傳分類後的原因。
 * 不改動儲存的草稿：由呼叫端依分類決定保留（retry）或丟棄（其餘）。
 */
export async function submitDraft(deps: SubmitDeps, draft: ProfileDraft): Promise<SubmitResult> {
  let body: ProviderProfileBody
  try {
    body = buildProfileBody(draft.fields, draft.signature)
  } catch {
    return { ok: false, failure: { kind: 'invalid', path: '', reason: '', message: t("Gateway 拒絕了這份資料，請修改後重新簽名。") } }
  }
  try {
    await deps.post(draft.address, body)
    return { ok: true, alreadyAccepted: false }
  } catch (error) {
    const failure = classifySubmitError(error)
    if (failure.kind !== 'version') return { ok: false, failure }
    // 409：前一次其實可能已被接受（回應遺失、逾時）。現行的就是這份簽名就算成功，否則要重簽
    try {
      const current = await deps.fetchCurrent(draft.address)
      if (current && sameProfileContent(draft.fields, current)) return { ok: true, alreadyAccepted: true }
      if (current) return { ok: false, failure: { ...failure, expected: failure.expected ?? current.version + 1 } }
    } catch {
      // 讀不到現行資料：照 409 的結果處理
    }
    return { ok: false, failure }
  }
}

/** 這個失敗之後，已簽好的草稿還能不能原樣重送 */
export function draftSurvives(failure: SubmitFailure): boolean {
  return failure.kind === 'retry'
}
