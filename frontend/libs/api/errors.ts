import { t, lazy } from '@/libs/i18n'
/**
 * Gateway API 錯誤型別與中文訊息。
 *
 * 契約（Backend/docs/Gateway_interface.yaml）：
 *   錯誤回應 = HTTP 狀態碼 + `{ code: number, message: string, requestId: string }`
 *   429 另帶 `Retry-After`（秒）。
 */

export type ApiErrorKind =
  | 'http' // Gateway 回傳非 2xx
  | 'network' // 連不上（含 CORS 被擋、DNS、連線被拒）
  | 'timeout' // 超過逾時上限
  | 'aborted' // 呼叫端主動取消（切換帳戶、離開頁面）
  | 'invalid_response' // 2xx 但內容不符契約
  | 'config' // 前端設定或參數錯誤，請求未送出

export interface ApiErrorInit {
  kind: ApiErrorKind
  message?: string
  status?: number | null
  code?: number | null
  requestId?: string | null
  retryAfterSec?: number | null
  serverMessage?: string | null
  detail?: ApiErrorDetail | null
  /** 支出委託與政策的錯誤附帶的原因碼（例如 register_by_passed）；只接受小寫英數與底線 */
  reason?: string | null
  /** 40914：伺服器要求的政策版本（現行版本加 1） */
  expected?: number | null
  /** 商家資料格式不合規時出錯的欄位（例如 name、website）；只接受固定格式的短字串 */
  path?: string | null
}

/**
 * 錯誤回應中的附加欄位（目前只有 40909 RECONCILIATION_HOLD 使用）：
 *   reason  LEDGER_ABOVE_CHAIN（帳本高於鏈上）｜CHAIN_UNKNOWN（無法讀取鏈上餘額）
 *   scope   account（只有這個帳戶）｜all（全體暫停）
 * 只接受這些已知值；其他值視為未知（null），不顯示 Gateway 提供的任意字串。
 */
export interface ApiErrorDetail {
  reason: 'LEDGER_ABOVE_CHAIN' | 'CHAIN_UNKNOWN' | null
  scope: 'account' | 'all' | null
}

export const GATEWAY_UNREACHABLE_MESSAGE = t("無法連線至 Gateway")

const CODE_MESSAGES: Record<number, string> = lazy(() => ({
  40001: t("請求格式錯誤"),
  40010: t("地址格式錯誤"),
  40402: t("此地址尚未註冊為供應商"),
  40404: t("找不到這筆跨鏈入金"),
  40405: t("找不到這筆代送請求"),
  40401: t("找不到這張憑證"),
  40016: t("不支援的鏈"),
  40011: t("金額格式錯誤或不足以支付費用"),
  40012: t("可用餘額不足"),
  40013: t("簽名無效或已超過有效時間，請重新簽名"),
  40018: t("這份簽名已經使用過"),
  40031: t("供應商有進行中的爭議，出金暫停"),
  40043: t("超過每日出金上限"),
  40044: t("低於最低出金金額"),
  40047: t("金額超過鏈上已結算的餘額，請等下一批結算（每小時）後再試"),
  40048: t("帳戶帳本有差額待對帳，暫停資金操作"),
  40049: t("帳戶有進行中的 Exit，暫停簽發與出金"),
  40051: t("手續費低於目前的下限"),
  40052: t("授權尚未生效或有效時間太短，請重新簽名"),
  40053: t("錢包中的 USDC 不足以支付授權的金額"),
  40054: t("找不到把這個代幣換成 USDC 的路徑"),
  40055: t("這條來源鏈不是此部署設定的跨鏈來源鏈"),
  40056: t("此部署有多條來源鏈，請先選擇來源鏈"),
  40100: t("簽名驗證失敗（帳戶、時間或簽名不符）"),
  40300: t("沒有權限查詢這筆資料"),
  40902: t("Nonce 已被使用，需要人工處理"),
  40908: t("這張憑證屬於先前的部署，無法在此處理"),
  40909: t("對帳發現帳本與鏈上餘額不一致，暫停簽發與出金，待查明後恢復"),
  50003: t("此部署未啟用這項功能"),
  42901: t("請求過於頻繁"),
  42902: t("此帳戶的代送次數已用完，請自行送出交易或稍後再試"),
  50000: t("Gateway 內部錯誤"),
  50002: t("Gateway 的簽署服務暫時無法使用"),
  50301: t("鏈上狀態暫時無法取得，資金操作已暫停"),
  50302: t("Gateway 的鏈上資料同步有缺口影響此帳戶，資金操作已暫停"),
  50303: t("這條來源鏈暫時無法使用（Gateway 尚未核對它的 RPC，或已停用），可改選其他來源鏈"),
  // 支出委託與代理政策
  40057: t("委託的欄位或時間不合法"),
  40058: t("憑證超出委託的單張上限或時間界線，或委託已到期"),
  40059: t("代理政策的內容不合法"),
  40060: t("代理政策的簽發時間超前太多"),
  40306: t("委託的剩餘額度不夠這張憑證的上限"),
  40307: t("委託還沒有政策，不能自主付款"),
  40308: t("供應商不在委託政策的允許清單內"),
  40406: t("找不到這份委託"),
  40407: t("這份委託還沒有政策"),
  40910: t("委託已撤銷"),
  40911: t("委託暫停自主簽發，等待對帳"),
  40912: t("委託還沒生效"),
  40913: t("這把委派金鑰已登記過其他委託"),
  40914: t("政策版本必須是現行版本加 1，請重新送出"),
  42903: t("委託政策的每小時簽發上限已達"),
  50304: t("讀不到委託在鏈上的撤銷狀態，暫停自主簽發"),
}))

function defaultMessage(init: ApiErrorInit): string {
  switch (init.kind) {
    case 'network':
      return t("無法連線至 Gateway")
    case 'timeout':
      return t("Gateway 回應逾時")
    case 'aborted':
      return t("請求已取消")
    case 'invalid_response':
      return t("Gateway 回應格式不符預期")
    case 'config':
      return t("前端設定錯誤，請求未送出")
    case 'http': {
      if (typeof init.code === 'number' && CODE_MESSAGES[init.code]) return CODE_MESSAGES[init.code]
      const status = init.status ?? 0
      if (status === 400) return t("請求格式錯誤")
      if (status === 404) return t("找不到資源（請確認 API 位址是否包含 /v1）")
      if (status === 429) return CODE_MESSAGES[42901]
      if (status === 503) return t("Gateway 服務暫時不可用")
      if (status >= 500) return t("Gateway 發生錯誤（HTTP {0}）", status)
      return t("請求失敗（HTTP {0}）", status)
    }
  }
}

export class ApiError extends Error {
  kind: ApiErrorKind
  status: number | null
  code: number | null
  requestId: string | null
  retryAfterSec: number | null
  /** Gateway 回傳的原始 message（已截斷）；僅供除錯顯示，不作為判斷依據。 */
  serverMessage: string | null
  detail: ApiErrorDetail | null
  reason: string | null
  expected: number | null
  path: string | null

  constructor(init: ApiErrorInit) {
    super(init.message ?? defaultMessage(init))
    this.name = 'ApiError'
    this.kind = init.kind
    this.status = init.status ?? null
    this.code = init.code ?? null
    this.requestId = init.requestId ?? null
    this.retryAfterSec = init.retryAfterSec ?? null
    this.serverMessage = init.serverMessage ?? null
    this.detail = init.detail ?? null
    this.reason = init.reason ?? null
    this.expected = init.expected ?? null
    this.path = init.path ?? null
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}

/** 把任何被拋出的值收斂成 ApiError，避免畫面拿到無法辨識的錯誤。 */
export function toApiError(value: unknown): ApiError {
  if (isApiError(value)) return value
  if (value instanceof Error && value.name === 'AbortError') return new ApiError({ kind: 'aborted' })
  if (value instanceof TypeError) return new ApiError({ kind: 'network' })
  return new ApiError({ kind: 'invalid_response', message: t("發生未預期的錯誤") })
}

const RETRY_AFTER_MAX_SEC = 300

/**
 * 解析 `Retry-After`：可為秒數或 HTTP 日期。無法解析回傳 null。
 * 結果限制在 1～300 秒，避免異常標頭造成立即重打或永久停擺。
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  let seconds: number
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    seconds = Math.ceil(Number(trimmed))
  } else {
    const at = Date.parse(trimmed)
    if (Number.isNaN(at)) return null
    seconds = Math.ceil((at - nowMs) / 1000)
  }
  if (!Number.isFinite(seconds)) return null
  return Math.min(Math.max(seconds, 1), RETRY_AFTER_MAX_SEC)
}

interface HeaderReader {
  get(name: string): string | null
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** 由非 2xx 回應建立 ApiError。body 可能不是契約格式（例如代理伺服器的 HTML 錯誤頁）。 */
export function buildHttpError(status: number, body: unknown, headers: HeaderReader): ApiError {
  let code: number | null = null
  let serverMessage: string | null = null
  let requestId: string | null = null
  let detail: ApiErrorDetail | null = null
  let reason: string | null = null
  let expected: number | null = null
  let path: string | null = null

  if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    if (typeof record.code === 'number' && Number.isFinite(record.code)) code = record.code
    if (typeof record.message === 'string') serverMessage = truncate(record.message, 200)
    if (typeof record.requestId === 'string' && record.requestId !== '') requestId = truncate(record.requestId, 100)
    if (typeof record.reason === 'string' && /^[a-z0-9_]{1,64}$/.test(record.reason)) reason = record.reason
    if (typeof record.path === 'string' && /^[A-Za-z0-9_.[\]]{1,64}$/.test(record.path)) path = record.path
    if (typeof record.expected === 'number' && Number.isSafeInteger(record.expected) && record.expected > 0) expected = record.expected
    if (record.reason !== undefined || record.scope !== undefined) {
      detail = {
        reason: record.reason === 'LEDGER_ABOVE_CHAIN' || record.reason === 'CHAIN_UNKNOWN' ? record.reason : null,
        scope: record.scope === 'account' || record.scope === 'all' ? record.scope : null,
      }
    }
  }
  if (requestId === null) {
    const header = headers.get('X-Request-Id')
    if (header) requestId = truncate(header, 100)
  }

  const retryAfterSec = status === 429 ? parseRetryAfter(headers.get('Retry-After')) : null

  return new ApiError({ kind: 'http', status, code, requestId, retryAfterSec, serverMessage, detail, reason, expected, path })
}

export function isNotFound(error: unknown): boolean {
  return isApiError(error) && error.kind === 'http' && error.status === 404
}

/**
 * `GET /providers/{address}` 的「未註冊」：必須同時是 HTTP 404 與契約錯誤碼 40402。
 * 只看 404 不夠：API 位址設錯（例如漏掉 /v1）也會得到 404，那是設定錯誤，不能顯示成「未註冊」。
 */
export function isProviderNotRegistered(error: unknown): boolean {
  return isNotFound(error) && (error as ApiError).code === 40402
}

export function isRateLimited(error: unknown): boolean {
  return isApiError(error) && error.kind === 'http' && error.status === 429
}

/** 給畫面使用的單行訊息。429 會附上等待秒數。 */
export function describeApiError(error: ApiError): string {
  if (isRateLimited(error)) {
    return error.retryAfterSec !== null
      ? t("請求過於頻繁，{0} 秒後自動重試", error.retryAfterSec)
      : t("請求過於頻繁，稍後自動重試")
  }
  if (error.kind === 'timeout') return t("Gateway 回應逾時（10 秒）")
  if (error.code === RECONCILIATION_HOLD_CODE && error.detail) {
    const parts = [
      error.detail.reason === 'LEDGER_ABOVE_CHAIN' ? t("帳本高於鏈上餘額") : error.detail.reason === 'CHAIN_UNKNOWN' ? t("無法讀取鏈上餘額") : null,
      error.detail.scope === 'all' ? t("全體帳戶暫停") : error.detail.scope === 'account' ? t("只影響這個帳戶") : null,
    ].filter((part): part is string => part !== null)
    return parts.length > 0 ? t("{0}（{1}）", error.message, parts.join(t("；"))) : error.message
  }
  // 委託與政策的錯誤：附上伺服器回報的原因碼（只有固定格式的小寫碼會留下）
  if ((error.code === 40057 || error.code === 40059) && error.reason) return t("{0}（{1}）", error.message, error.reason)
  return error.message
}

/** 40909 RECONCILIATION_HOLD（HTTP 409）：對帳發現帳本高於鏈上或讀不到鏈上餘額，暫停簽發與出金。 */
export const RECONCILIATION_HOLD_CODE = 40909
