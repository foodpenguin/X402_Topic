/**
 * Gateway API 錯誤型別與中文訊息（TASK-FE-A3）。
 *
 * 契約（Backend/docs/API_v3_Frontend_Contract.md）：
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

export const GATEWAY_UNREACHABLE_MESSAGE = '無法連線至 Gateway'

const CODE_MESSAGES: Record<number, string> = {
  40001: '請求格式錯誤',
  40010: '地址格式錯誤',
  40402: '此地址尚未註冊為供應商',
  40404: '找不到這筆跨鏈入金',
  40405: '找不到這筆代送請求',
  40401: '找不到這張憑證',
  40016: '不支援的鏈',
  40011: '金額格式錯誤或不足以支付費用',
  40012: '可用餘額不足',
  40013: '簽名無效或已超過有效時間，請重新簽名',
  40018: '這份簽名已經使用過',
  40031: '供應商有進行中的爭議，出金暫停',
  40043: '超過每日出金上限',
  40044: '低於最低出金金額',
  40047: '金額超過鏈上已結算的餘額，請等下一批結算（每小時）後再試',
  40048: '帳戶帳本有差額待對帳，暫停資金操作',
  40049: '帳戶有進行中的 Exit，暫停簽發與出金',
  40051: '手續費低於目前的下限',
  40052: '授權尚未生效或有效時間太短，請重新簽名',
  40053: '錢包中的 USDC 不足以支付授權的金額',
  40054: '找不到把這個代幣換成 USDC 的路徑',
  40100: '簽名驗證失敗（帳戶、時間或簽名不符）',
  40300: '沒有權限查詢這筆資料',
  40902: 'Nonce 已被使用，需要人工處理',
  40908: '這張憑證屬於先前的部署，無法在此處理',
  40909: '對帳發現帳本與鏈上餘額不一致，暫停簽發與出金，待查明後恢復',
  50003: '此部署未啟用這項功能',
  42901: '請求過於頻繁',
  42902: '此帳戶的代送次數已用完，請自行送出交易或稍後再試',
  50000: 'Gateway 內部錯誤',
  50002: 'Gateway 的簽署服務暫時無法使用',
  50301: '鏈上狀態暫時無法取得，資金操作已暫停',
  50302: 'Indexer 有未處理的缺口影響此帳戶，資金操作已暫停',
}

function defaultMessage(init: ApiErrorInit): string {
  switch (init.kind) {
    case 'network':
      return GATEWAY_UNREACHABLE_MESSAGE
    case 'timeout':
      return 'Gateway 回應逾時'
    case 'aborted':
      return '請求已取消'
    case 'invalid_response':
      return 'Gateway 回應格式不符預期'
    case 'config':
      return '前端設定錯誤，請求未送出'
    case 'http': {
      if (typeof init.code === 'number' && CODE_MESSAGES[init.code]) return CODE_MESSAGES[init.code]
      const status = init.status ?? 0
      if (status === 400) return '請求格式錯誤'
      if (status === 404) return '找不到資源（請確認 API 位址是否包含 /v1）'
      if (status === 429) return CODE_MESSAGES[42901]
      if (status === 503) return 'Gateway 服務暫時不可用'
      if (status >= 500) return `Gateway 發生錯誤（HTTP ${status}）`
      return `請求失敗（HTTP ${status}）`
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
  return new ApiError({ kind: 'invalid_response', message: '發生未預期的錯誤' })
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

  if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    if (typeof record.code === 'number' && Number.isFinite(record.code)) code = record.code
    if (typeof record.message === 'string') serverMessage = truncate(record.message, 200)
    if (typeof record.requestId === 'string' && record.requestId !== '') requestId = truncate(record.requestId, 100)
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

  return new ApiError({ kind: 'http', status, code, requestId, retryAfterSec, serverMessage, detail })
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
      ? `請求過於頻繁，${error.retryAfterSec} 秒後自動重試`
      : '請求過於頻繁，稍後自動重試'
  }
  if (error.kind === 'timeout') return 'Gateway 回應逾時（10 秒）'
  if (error.code === RECONCILIATION_HOLD_CODE && error.detail) {
    const parts = [
      error.detail.reason === 'LEDGER_ABOVE_CHAIN' ? '帳本高於鏈上餘額' : error.detail.reason === 'CHAIN_UNKNOWN' ? '無法讀取鏈上餘額' : null,
      error.detail.scope === 'all' ? '全體帳戶暫停' : error.detail.scope === 'account' ? '只影響這個帳戶' : null,
    ].filter((part): part is string => part !== null)
    return parts.length > 0 ? `${error.message}（${parts.join('；')}）` : error.message
  }
  return error.message
}

/** 40909 RECONCILIATION_HOLD（HTTP 409）：對帳發現帳本高於鏈上或讀不到鏈上餘額，暫停簽發與出金。 */
export const RECONCILIATION_HOLD_CODE = 40909
