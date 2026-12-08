import { t } from '@/libs/i18n'
/**
 * 供應商付款中介層的下載：`GET /provider/{address}/sdk`（AuthQuery，簽名內容的資源 ID 固定為 "sdk"）。
 * 只有已註冊的供應商本人拿得到；回應是 npm 套件（.tgz，application/gzip），不是 JSON，所以不走 apiGet。
 * 逾時、取消與錯誤處理與 apiGet 相同；不重試（由呼叫端決定）。
 *
 * 錯誤（ApiError）：401／40100 簽名無效或過期；403 簽名者不是路徑上的地址；404／40402 尚未註冊為供應商；
 * 429 限流；503 讀不到鏈上 Registry。
 */
import { appConfig } from '../config'
import { buildUrl, REQUEST_TIMEOUT_MS } from './client'
import { ApiError, buildHttpError, describeApiError, isProviderNotRegistered, isRateLimited, toApiError } from './errors'
import { isAddress } from './validate'
import { isUserRejection } from '../wallet-select'

/** AuthQuery 簽名內容的資源 ID（Gateway 的 requireAuthQuery 用固定字串） */
export const PROVIDER_SDK_SCOPE_ID = 'sdk'
/** Gateway 沒有（或瀏覽器讀不到）Content-Disposition 時的檔名 */
export const PROVIDER_SDK_DEFAULT_FILENAME = 'settle402-provider.tgz'
/** 套件約 70 KB；超過這個大小視為不是預期的回應 */
export const PROVIDER_SDK_MAX_BYTES = 8 * 1024 * 1024

export interface ProviderSdkAuth {
  account: string
  timestamp: number
  signature: string
}

export interface ProviderSdkFile {
  blob: Blob
  filename: string
}

export interface ProviderSdkOptions {
  signal?: AbortSignal
  baseUrl?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/** 取出 `attachment; filename="x.tgz"` 的檔名；只接受安全的檔名（不含路徑與控制字元），否則回傳 null。 */
export function parseAttachmentFilename(header: string | null | undefined): string | null {
  if (typeof header !== 'string') return null
  const match = /filename="([^"\\/\r\n]{1,100})"/i.exec(header)
  if (!match) return null
  const name = match[1]
  return /^[A-Za-z0-9._-]+\.tgz$/.test(name) ? name : null
}

export async function fetchProviderSdk(address: string, auth: ProviderSdkAuth, options: ProviderSdkOptions = {}): Promise<ProviderSdkFile> {
  if (!isAddress(address)) throw new ApiError({ kind: 'config', message: t("地址格式錯誤，請求未送出") })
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
    return new ApiError({ kind: 'network' })
  }

  try {
    let response: Response
    try {
      response = await fetchImpl(buildUrl(baseUrl, `/provider/${address}/sdk`), {
        method: 'GET',
        headers: {
          Accept: 'application/gzip',
          'X-Auth-Account': auth.account,
          'X-Auth-Timestamp': String(auth.timestamp),
          'X-Auth-Signature': auth.signature,
        },
        signal: controller.signal,
        cache: 'no-store',
      })
    } catch {
      throw failure()
    }

    if (!response.ok) {
      let body: unknown = null
      try {
        body = JSON.parse(await response.text())
      } catch {
        // 錯誤內容不是 JSON（例如代理伺服器的錯誤頁）：只用狀態碼判斷
      }
      throw buildHttpError(response.status, body, response.headers)
    }

    let buffer: ArrayBuffer
    try {
      buffer = await response.arrayBuffer()
    } catch {
      throw failure()
    }
    const requestId = response.headers.get('X-Request-Id')
    // gzip 的前兩個位元組固定為 1f 8b；不是的話多半是代理伺服器回了網頁
    const head = new Uint8Array(buffer.slice(0, 2))
    if (buffer.byteLength === 0 || buffer.byteLength > PROVIDER_SDK_MAX_BYTES || head[0] !== 0x1f || head[1] !== 0x8b) {
      throw new ApiError({ kind: 'invalid_response', status: response.status, requestId, message: t("Gateway 回應格式不符預期") })
    }
    return {
      blob: new Blob([buffer], { type: 'application/gzip' }),
      filename: parseAttachmentFilename(response.headers.get('Content-Disposition')) ?? PROVIDER_SDK_DEFAULT_FILENAME,
    }
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }
}

export interface SdkDownloadProblem {
  /** cancelled：使用者在錢包取消簽名（不是錯誤）；not-registered：尚未註冊為供應商；rate-limited；error：其他 */
  kind: 'cancelled' | 'not-registered' | 'rate-limited' | 'error'
  message: string
}

/** 錢包的錯誤常把使用者取消包在 cause 裡 */
function causeChain(error: unknown): unknown[] {
  const out: unknown[] = []
  let cursor: unknown = error
  for (let i = 0; i < 6 && cursor !== null && typeof cursor === 'object'; i++) {
    out.push(cursor)
    cursor = (cursor as { cause?: unknown }).cause
  }
  return out
}

/** 把簽名或下載時拋出的錯誤整理成畫面要顯示的一行說明。 */
export function describeSdkDownloadError(error: unknown): SdkDownloadProblem {
  if (causeChain(error).some(isUserRejection)) {
    return { kind: 'cancelled', message: t("你在錢包中取消了簽名，沒有下載任何檔案。") }
  }
  // 部署資訊尚未取得等流程錯誤：訊息本身已是給使用者看的中文
  if (error instanceof Error && error.name === 'FlowError') return { kind: 'error', message: error.message }
  if (error instanceof ApiError || error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')) {
    const api = toApiError(error)
    if (isProviderNotRegistered(api)) {
      return { kind: 'not-registered', message: t("這個錢包地址還不是已註冊的供應商。請先到「成為供應商」完成質押註冊，再回來下載。") }
    }
    if (isRateLimited(api)) {
      return {
        kind: 'rate-limited',
        message: api.retryAfterSec !== null ? t("請求過於頻繁，請 {0} 秒後再試一次", api.retryAfterSec) : t("請求過於頻繁，請稍後再試一次"),
      }
    }
    if (api.kind === 'http' && api.status === 401) {
      return { kind: 'error', message: t("簽名驗證失敗或已超過有效時間，請再按一次並重新簽名。") }
    }
    return { kind: 'error', message: describeApiError(api) }
  }
  if (error instanceof Error && error.message) return { kind: 'error', message: error.message.slice(0, 240) }
  return { kind: 'error', message: t("發生未預期的錯誤") }
}
