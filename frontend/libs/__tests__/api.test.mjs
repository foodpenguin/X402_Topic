import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiGet, buildUrl } from '../api/client.ts'
import {
  ApiError,
  GATEWAY_UNREACHABLE_MESSAGE,
  buildHttpError,
  describeApiError,
  isProviderNotRegistered,
  isRateLimited,
  parseRetryAfter,
  toApiError,
} from '../api/errors.ts'

const BASE = 'http://gateway.test/v1'

function headers(map = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]))
  return { get: (name) => lower[name.toLowerCase()] ?? null }
}

function jsonResponse(status, body, headerMap = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headerMap },
  })
}

async function rejected(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('預期會拋出錯誤')
}

/** 永遠不回應、只在被中止時 reject 的 fetch，用來模擬卡住的請求。 */
function hangingFetch() {
  return (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    })
}

test('buildHttpError：解析契約格式 { code, message, requestId }', () => {
  const error = buildHttpError(404, { code: 40402, message: 'provider not found', requestId: 'req-1' }, headers())
  assert.equal(error.kind, 'http')
  assert.equal(error.status, 404)
  assert.equal(error.code, 40402)
  assert.equal(error.requestId, 'req-1')
  assert.equal(error.message, '此地址尚未註冊為供應商')
  assert.equal(error.serverMessage, 'provider not found')
  assert.equal(isProviderNotRegistered(error), true)
})

test('buildHttpError：body 不是契約格式時以狀態碼給訊息，requestId 取自標頭', () => {
  const error = buildHttpError(500, null, headers({ 'X-Request-Id': 'req-h' }))
  assert.equal(error.code, null)
  assert.equal(error.requestId, 'req-h')
  assert.equal(error.message, 'Gateway 發生錯誤（HTTP 500）')
  const html = buildHttpError(404, '<html>Not Found</html>', headers())
  assert.equal(html.code, null)
  assert.match(html.message, /\/v1/)
})

test('isProviderNotRegistered：沒有 40402 的 404 不算未註冊（可能是 API 位址設錯）', () => {
  assert.equal(isProviderNotRegistered(buildHttpError(404, null, headers())), false)
  assert.equal(isProviderNotRegistered(buildHttpError(404, { code: 40400 }, headers())), false)
  assert.equal(isProviderNotRegistered(buildHttpError(500, { code: 40402 }, headers())), false)
  assert.equal(isProviderNotRegistered(new ApiError({ kind: 'network' })), false)
})

test('buildHttpError：429 帶 Retry-After', () => {
  const error = buildHttpError(
    429,
    { code: 42901, message: 'slow down', requestId: 'r' },
    headers({ 'Retry-After': '7' })
  )
  assert.equal(isRateLimited(error), true)
  assert.equal(error.retryAfterSec, 7)
  assert.equal(describeApiError(error), '請求過於頻繁，7 秒後自動重試')
  const noHeader = buildHttpError(429, null, headers())
  assert.equal(noHeader.retryAfterSec, null)
  assert.equal(describeApiError(noHeader), '請求過於頻繁，稍後自動重試')
})

test('parseRetryAfter：秒數、HTTP 日期、上下限與不合法值', () => {
  assert.equal(parseRetryAfter('7'), 7)
  assert.equal(parseRetryAfter('0'), 1)
  assert.equal(parseRetryAfter('2.2'), 3)
  assert.equal(parseRetryAfter('99999'), 300)
  const now = Date.UTC(2026, 9, 3, 12, 0, 0)
  assert.equal(parseRetryAfter('Sat, 03 Oct 2026 12:00:30 GMT', now), 30)
  assert.equal(parseRetryAfter('Sat, 03 Oct 2026 11:00:00 GMT', now), 1)
  assert.equal(parseRetryAfter('soon'), null)
  assert.equal(parseRetryAfter(''), null)
  assert.equal(parseRetryAfter(null), null)
})

test('toApiError：把任意錯誤收斂成 ApiError', () => {
  assert.equal(toApiError(new TypeError('Failed to fetch')).message, GATEWAY_UNREACHABLE_MESSAGE)
  const abort = new Error('aborted')
  abort.name = 'AbortError'
  assert.equal(toApiError(abort).kind, 'aborted')
  assert.equal(toApiError('weird').kind, 'invalid_response')
  const original = new ApiError({ kind: 'timeout' })
  assert.equal(toApiError(original), original)
})

test('buildUrl：組合路徑與查詢字串', () => {
  assert.equal(buildUrl('http://h/v1/', '/meta'), 'http://h/v1/meta')
  assert.equal(
    buildUrl('http://h/v1', 'providers', { page: 1, pageSize: 24, skip: undefined }),
    'http://h/v1/providers?page=1&pageSize=24'
  )
})

test('apiGet：成功回傳 body 與 X-Request-Id', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return jsonResponse(200, { ok: true }, { 'X-Request-Id': 'req-ok' })
  }
  const result = await apiGet('/meta', { baseUrl: BASE, fetchImpl })
  assert.deepEqual(result, { body: { ok: true }, requestId: 'req-ok' })
  assert.equal(seen.url, 'http://gateway.test/v1/meta')
  assert.equal(seen.init.method, 'GET')
  // 只送 CORS 安全清單內的標頭，不會觸發 preflight
  assert.deepEqual(Object.keys(seen.init.headers), ['Accept'])
})

test('apiGet：未設定 API 位址時不送出請求', async () => {
  let called = false
  const fetchImpl = async () => {
    called = true
  }
  const error = await rejected(apiGet('/meta', { baseUrl: null, fetchImpl }))
  assert.equal(error.kind, 'config')
  assert.equal(called, false)
})

test('apiGet：fetch 拋 TypeError（斷網、CORS）→ 無法連線至 Gateway', async () => {
  const fetchImpl = async () => {
    throw new TypeError('Failed to fetch')
  }
  const error = await rejected(apiGet('/meta', { baseUrl: BASE, fetchImpl }))
  assert.ok(error instanceof ApiError)
  assert.equal(error.kind, 'network')
  assert.equal(error.message, GATEWAY_UNREACHABLE_MESSAGE)
})

test('apiGet：404／429／500 轉為對應錯誤並保留 requestId', async () => {
  const notFound = await rejected(
    apiGet('/providers/0x', {
      baseUrl: BASE,
      fetchImpl: async () => jsonResponse(404, { code: 40402, message: 'nope', requestId: 'r404' }),
    })
  )
  assert.equal(notFound.status, 404)
  assert.equal(notFound.code, 40402)
  assert.equal(notFound.requestId, 'r404')

  const limited = await rejected(
    apiGet('/meta', {
      baseUrl: BASE,
      fetchImpl: async () =>
        jsonResponse(429, { code: 42901, message: 'x', requestId: 'r429' }, { 'Retry-After': '12' }),
    })
  )
  assert.equal(limited.retryAfterSec, 12)

  const broken = await rejected(
    apiGet('/meta', {
      baseUrl: BASE,
      fetchImpl: async () =>
        new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'X-Request-Id': 'r502' } }),
    })
  )
  assert.equal(broken.status, 502)
  assert.equal(broken.code, null)
  assert.equal(broken.requestId, 'r502')
})

test('apiGet：2xx 但不是 JSON → invalid_response', async () => {
  const html = await rejected(
    apiGet('/meta', { baseUrl: BASE, fetchImpl: async () => new Response('<html>', { status: 200 }) })
  )
  assert.equal(html.kind, 'invalid_response')
  const empty = await rejected(
    apiGet('/meta', { baseUrl: BASE, fetchImpl: async () => new Response('', { status: 200 }) })
  )
  assert.equal(empty.kind, 'invalid_response')
})

test('apiGet：逾時 → timeout（並中止底層請求）', async () => {
  const started = Date.now()
  const error = await rejected(apiGet('/meta', { baseUrl: BASE, timeoutMs: 30, fetchImpl: hangingFetch() }))
  assert.equal(error.kind, 'timeout')
  assert.ok(Date.now() - started < 2000)
})

test('apiGet：外部 AbortSignal 取消 → aborted（不會被當成逾時或斷網）', async () => {
  const controller = new AbortController()
  const pending = rejected(
    apiGet('/meta', { baseUrl: BASE, signal: controller.signal, timeoutMs: 5000, fetchImpl: hangingFetch() })
  )
  setTimeout(() => controller.abort(), 10)
  assert.equal((await pending).kind, 'aborted')

  const already = new AbortController()
  already.abort()
  let called = false
  const fetchImpl = async () => {
    called = true
  }
  const error = await rejected(apiGet('/meta', { baseUrl: BASE, signal: already.signal, fetchImpl }))
  assert.equal(error.kind, 'aborted')
  assert.equal(called, false)
})

test('apiGet：讀取 body 途中逾時也算 timeout', async () => {
  const fetchImpl = async (url, init) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: () =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')))
      }),
  })
  const error = await rejected(apiGet('/meta', { baseUrl: BASE, timeoutMs: 30, fetchImpl }))
  assert.equal(error.kind, 'timeout')
})

test('40909 RECONCILIATION_HOLD：中文訊息，附上原因與範圍；未知的值不顯示', () => {
  const hold = buildHttpError(409, { code: 40909, message: 'held', requestId: 'r', reason: 'LEDGER_ABOVE_CHAIN', scope: 'account' }, headers())
  assert.equal(hold.code, 40909)
  assert.deepEqual(hold.detail, { reason: 'LEDGER_ABOVE_CHAIN', scope: 'account' })
  assert.match(hold.message, /對帳發現帳本與鏈上餘額不一致/)
  assert.equal(describeApiError(hold), `${hold.message}（帳本高於鏈上餘額；只影響這個帳戶）`)
  const all = buildHttpError(409, { code: 40909, reason: 'CHAIN_UNKNOWN', scope: 'all' }, headers())
  assert.match(describeApiError(all), /無法讀取鏈上餘額；全體帳戶暫停/)
  const odd = buildHttpError(409, { code: 40909, reason: '<script>', scope: 'everyone' }, headers())
  assert.deepEqual(odd.detail, { reason: null, scope: null })
  assert.equal(describeApiError(odd), odd.message)
  assert.equal(buildHttpError(500, { code: 50000 }, headers()).detail, null)
})
