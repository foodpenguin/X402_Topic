/**
 * Gateway 讀取 API 的 HTTP client（TASK-FE-A3）。
 *
 * - 只有 GET；本階段沒有任何寫入操作。
 * - 逾時 10 秒（涵蓋連線與讀取 body）；外部 AbortSignal 取消時立刻中止。
 * - 不在這一層重試：重試次數與 429 退避由 libs/query-policy.ts 統一決定，避免兩層重試相乘成請求風暴。
 * - 只送 CORS 安全清單內的標頭（Accept），不會觸發 preflight。
 * - Gateway 的讀取端點是公開的，不帶任何認證；Privy token 不會、也不可以送給 Gateway。
 */
import { appConfig } from '../config'
import { ApiError, buildHttpError } from './errors'

export const REQUEST_TIMEOUT_MS = 10_000

export type QueryParams = Record<string, string | number | undefined>

export interface ApiGetOptions {
  signal?: AbortSignal
  query?: QueryParams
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
    throw new ApiError({ kind: 'config', message: 'API 位址未設定或無效（NEXT_PUBLIC_API_BASE_URL），請求未送出' })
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
      response = await fetchImpl(buildUrl(baseUrl, path, options.query), {
        method: 'GET',
        headers: { Accept: 'application/json' },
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
        message: 'Gateway 回應不是合法的 JSON',
      })
    }
    return { body: parsed.value, requestId }
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }
}
