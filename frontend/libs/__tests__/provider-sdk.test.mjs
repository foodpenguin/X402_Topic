import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError } from '../api/errors.ts'
import {
  PROVIDER_SDK_DEFAULT_FILENAME,
  describeSdkDownloadError,
  fetchProviderSdk,
  parseAttachmentFilename,
} from '../api/provider-sdk.ts'

const ADDRESS = '0x1111111111111111111111111111111111111111'
const AUTH = { account: ADDRESS, timestamp: 1_700_000_000, signature: '0xabc' }
const BASE = 'http://gateway.test/v1'
const GZIP = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3])

function fakeFetch(respond) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    return respond(url, init)
  }
  fn.calls = calls
  return fn
}

test('parseAttachmentFilename：只接受安全的 .tgz 檔名', () => {
  assert.equal(parseAttachmentFilename('attachment; filename="settle402-provider-3.0.0.tgz"'), 'settle402-provider-3.0.0.tgz')
  assert.equal(parseAttachmentFilename(null), null)
  assert.equal(parseAttachmentFilename('attachment'), null)
  assert.equal(parseAttachmentFilename('attachment; filename="../evil.tgz"'), null)
  assert.equal(parseAttachmentFilename('attachment; filename="a.exe"'), null)
})

test('fetchProviderSdk：送出 AuthQuery 標頭，回傳 gzip 內容與檔名', async () => {
  const fetchImpl = fakeFetch(
    () => new Response(GZIP, { status: 200, headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="settle402-provider-3.0.0.tgz"' } })
  )
  const file = await fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl })
  assert.equal(file.filename, 'settle402-provider-3.0.0.tgz')
  assert.equal(file.blob.type, 'application/gzip')
  assert.deepEqual(new Uint8Array(await file.blob.arrayBuffer()), GZIP)
  const [call] = fetchImpl.calls
  assert.equal(call.url, `${BASE}/provider/${ADDRESS}/sdk`)
  assert.equal(call.init.method, 'GET')
  assert.equal(call.init.headers['X-Auth-Account'], ADDRESS)
  assert.equal(call.init.headers['X-Auth-Timestamp'], '1700000000')
  assert.equal(call.init.headers['X-Auth-Signature'], '0xabc')
})

test('fetchProviderSdk：沒有 Content-Disposition 時用預設檔名', async () => {
  const fetchImpl = fakeFetch(() => new Response(GZIP, { status: 200 }))
  const file = await fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl })
  assert.equal(file.filename, PROVIDER_SDK_DEFAULT_FILENAME)
})

test('fetchProviderSdk：地址或 API 位址有誤時不送出請求', async () => {
  const fetchImpl = fakeFetch(() => new Response(GZIP))
  await assert.rejects(() => fetchProviderSdk('0x123', AUTH, { baseUrl: BASE, fetchImpl }), (e) => e instanceof ApiError && e.kind === 'config')
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: null, fetchImpl }), (e) => e instanceof ApiError && e.kind === 'config')
  assert.equal(fetchImpl.calls.length, 0)
})

test('fetchProviderSdk：HTTP 錯誤依契約轉成 ApiError（40402、429、401）', async () => {
  const notRegistered = fakeFetch(() => new Response(JSON.stringify({ code: 40402, message: 'Provider not found', requestId: 'r1' }), { status: 404 }))
  await assert.rejects(
    () => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: notRegistered }),
    (e) => e instanceof ApiError && e.status === 404 && e.code === 40402
  )
  const limited = fakeFetch(() => new Response(JSON.stringify({ code: 42901, message: 'x' }), { status: 429, headers: { 'Retry-After': '12' } }))
  await assert.rejects(
    () => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: limited }),
    (e) => e instanceof ApiError && e.status === 429 && e.retryAfterSec === 12
  )
  const html = fakeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }))
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: html }), (e) => e instanceof ApiError && e.status === 502)
})

test('fetchProviderSdk：連線失敗、取消、逾時與不是 gzip 的回應', async () => {
  const down = fakeFetch(() => {
    throw new TypeError('fetch failed')
  })
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: down }), (e) => e instanceof ApiError && e.kind === 'network')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: down, signal: controller.signal }),
    (e) => e instanceof ApiError && e.kind === 'aborted'
  )

  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: hang, timeoutMs: 20 }), (e) => e instanceof ApiError && e.kind === 'timeout')

  const page = fakeFetch(() => new Response('<html>login</html>', { status: 200 }))
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: page }), (e) => e instanceof ApiError && e.kind === 'invalid_response')
  const empty = fakeFetch(() => new Response(new Uint8Array(0), { status: 200 }))
  await assert.rejects(() => fetchProviderSdk(ADDRESS, AUTH, { baseUrl: BASE, fetchImpl: empty }), (e) => e instanceof ApiError && e.kind === 'invalid_response')
})

test('describeSdkDownloadError：取消簽名、未註冊、限流、簽名過期與其他錯誤', () => {
  assert.equal(describeSdkDownloadError(Object.assign(new Error('User rejected the request.'), { code: 4001 })).kind, 'cancelled')
  assert.equal(describeSdkDownloadError(new Error('wrapped', { cause: { code: 4001 } })).kind, 'cancelled')

  const notRegistered = new ApiError({ kind: 'http', status: 404, code: 40402 })
  assert.equal(describeSdkDownloadError(notRegistered).kind, 'not-registered')
  // 只有 404 沒有契約錯誤碼（例如 API 位址漏了 /v1）不是「未註冊」
  assert.equal(describeSdkDownloadError(new ApiError({ kind: 'http', status: 404 })).kind, 'error')

  const limited = describeSdkDownloadError(new ApiError({ kind: 'http', status: 429, retryAfterSec: 30 }))
  assert.equal(limited.kind, 'rate-limited')
  assert.match(limited.message, /30/)

  const unauthorized = describeSdkDownloadError(new ApiError({ kind: 'http', status: 401, code: 40100 }))
  assert.equal(unauthorized.kind, 'error')

  assert.equal(describeSdkDownloadError(new ApiError({ kind: 'network' })).kind, 'error')
  const flow = describeSdkDownloadError(Object.assign(new Error('尚未取得部署資訊，無法簽名。'), { name: 'FlowError' }))
  assert.equal(flow.message, '尚未取得部署資訊，無法簽名。')
  assert.equal(describeSdkDownloadError('weird').kind, 'error')
})
