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
}

export const GATEWAY_UNREACHABLE_MESSAGE = '無法連線至 Gateway'

const CODE_MESSAGES: Record<number, string> = {
  40010: '地址格式錯誤',
  40402: '此地址尚未註冊為供應商',
  40404: '找不到這筆跨鏈入金',
  40016: '不支援的來源鏈',
  40011: '金額格式錯誤或不足以支付費用',
  50003: '此部署未啟用這項功能',
  42901: '請求過於頻繁',
  50000: 'Gateway 內部錯誤',
  50301: 'Gateway 服務暫時不可用',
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
      if (status === 503) return CODE_MESSAGES[50301]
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

  constructor(init: ApiErrorInit) {
    super(init.message ?? defaultMessage(init))
    this.name = 'ApiError'
    this.kind = init.kind
    this.status = init.status ?? null
    this.code = init.code ?? null
    this.requestId = init.requestId ?? null
    this.retryAfterSec = init.retryAfterSec ?? null
    this.serverMessage = init.serverMessage ?? null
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

  if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    if (typeof record.code === 'number' && Number.isFinite(record.code)) code = record.code
    if (typeof record.message === 'string') serverMessage = truncate(record.message, 200)
    if (typeof record.requestId === 'string' && record.requestId !== '') requestId = truncate(record.requestId, 100)
  }
  if (requestId === null) {
    const header = headers.get('X-Request-Id')
    if (header) requestId = truncate(header, 100)
  }

  const retryAfterSec = status === 429 ? parseRetryAfter(headers.get('Retry-After')) : null

  return new ApiError({ kind: 'http', status, code, requestId, retryAfterSec, serverMessage })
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
  return error.message
}
