import { t } from '@/libs/i18n'
/**
 * Gateway 讀取 API 的 HTTP client（TASK-FE-A3）。
 *
 * - 以 GET 為主。POST 用於跨鏈入金登記、出金申請與 Gasless 送件；簽名一律由使用者的錢包產生，
 *   這一層只負責傳送，不持有任何金鑰。
 * - 逾時 10 秒（涵蓋連線與讀取 body）；外部 AbortSignal 取消時立刻中止。
 * - 不在這一層重試：重試次數與 429 退避由 libs/query-policy.ts 統一決定，避免兩層重試相乘成請求風暴。
 * - 一般 GET 只送 CORS 安全清單內的標頭（Accept），不會觸發 preflight；POST 另帶 Content-Type: application/json。
 *   需要帳戶簽名的查詢（結算證據）另帶 X-Auth-*（Gateway 的 CORS 已允許這些標頭）。
 * - Gateway 的讀取端點是公開的，不帶任何認證；Privy token 不會、也不可以送給 Gateway。
 */
import { appConfig } from '../config'
import { ApiError, buildHttpError } from './errors'

export const REQUEST_TIMEOUT_MS = 10_000

export type QueryParams = Record<string, string | number | undefined>

export interface ApiGetOptions {
  signal?: AbortSignal
  query?: QueryParams
  /** 設定時以 POST 送出這個 JSON 內容（見 apiPost）。 */
  jsonBody?: unknown
  /** 額外的請求標頭（例如 AuthQuery 的 X-Auth-*）。 */
  headers?: Record<string, string>
  /** 測試用：覆寫 base URL、逾時與 fetch 實作。 */
  baseUrl?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface ApiGetResult {
  body: unknown
  requestId: string | null
}

export function buildUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const base = baseUrl.replace(/\/+$/, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  let url = `${base}${suffix}`
  if (query) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value))
    }
    const qs = params.toString()
    if (qs !== '') url += `?${qs}`
  }
  return url
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  if (text.trim() === '') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

export async function apiGet(path: string, options: ApiGetOptions = {}): Promise<ApiGetResult> {
  const baseUrl = options.baseUrl === undefined ? appConfig.apiBaseUrl : options.baseUrl
  if (!baseUrl) {
    throw new ApiError({ kind: 'config', message: t("API 位址未設定或無效（NEXT_PUBLIC_API_BASE_URL），請求未送出") })
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const external = options.signal

  if (external?.aborted) throw new ApiError({ kind: 'aborted' })

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onExternalAbort = () => controller.abort()
  external?.addEventListener('abort', onExternalAbort, { once: true })

  const failure = (): ApiError => {
    if (timedOut) return new ApiError({ kind: 'timeout' })
    if (external?.aborted) return new ApiError({ kind: 'aborted' })
    // fetch 對 CORS 失敗、DNS 失敗、連線被拒都只會拋 TypeError，瀏覽器不提供更細的原因。
    return new ApiError({ kind: 'network' })
  }

  try {
    let response: Response
    try {
      const isPost = options.jsonBody !== undefined
      response = await fetchImpl(buildUrl(baseUrl, path, options.query), {
        method: isPost ? 'POST' : 'GET',
        headers: {
          ...(isPost ? { Accept: 'application/json', 'Content-Type': 'application/json' } : { Accept: 'application/json' }),
          ...options.headers,
        },
        ...(isPost ? { body: JSON.stringify(options.jsonBody) } : {}),
        signal: controller.signal,
        cache: 'no-store',
      })
    } catch {
      throw failure()
    }

    let text: string
    try {
      text = await response.text()
    } catch {
      throw failure()
    }

    const parsed = parseJson(text)

    if (!response.ok) {
      throw buildHttpError(response.status, parsed.ok ? parsed.value : null, response.headers)
    }

    const requestId = response.headers.get('X-Request-Id')
    if (!parsed.ok) {
      throw new ApiError({
        kind: 'invalid_response',
        status: response.status,
        requestId,
        message: t("Gateway 回應不是合法的 JSON"),
      })
    }
    return { body: parsed.value, requestId }
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }
}

/** 以 JSON 內容送出 POST；逾時、取消與錯誤處理與 apiGet 相同。不重試（由呼叫端決定）。 */
export function apiPost(path: string, jsonBody: unknown, options: Omit<ApiGetOptions, 'jsonBody'> = {}): Promise<ApiGetResult> {
  return apiGet(path, { ...options, jsonBody })
}
