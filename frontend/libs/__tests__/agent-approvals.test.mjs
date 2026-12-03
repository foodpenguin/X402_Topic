import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ApprovalApiError,
  AUTO_LOGOUT_KEY,
  DEVICE_ID_KEY,
  createApprovalsClient,
  describeApprovalCode,
  describeApprovalError,
  generateDeviceId,
  hasEvidenceBundle,
  isTransientApprovalError,
  parseApprovalList,
  parseApprovalView,
  parseExactTypedData,
  parseReprobe,
  parseRequirementsChanged,
  readAutoLogout,
  autoLogoutDefault,
  readOrCreateDeviceId,
  resetMemoryDeviceIdForTests,
  writeAutoLogout,
} from '../agent-approvals.ts'
import { AgentServiceError, AgentSessionStore } from '../agent-service.ts'
import { setCurrentLang } from '../i18n.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const PROVIDER = '0x00000000000000000000000000000000000000a1'
const DEVICE = 'device_abcdef0123456789'

// 伺服器的 consoleView 長相（Backend/agent-service/src/payments/service.js 的 consoleView）
function rawView(over = {}) {
  return {
    id: 'req_1',
    kind: 'settle402',
    status: 'PENDING',
    clientId: 'client_1',
    provider: PROVIDER,
    payTo: PROVIDER,
    endpointUrl: 'https://api.provider.example/v1',
    endpointHost: 'api.provider.example',
    method: 'POST',
    path: '/chat',
    pricePerCall: '1000000',
    suggestedCap: '1000000',
    strict: true,
    reason: 'try the API',
    reasonTrusted: false,
    createdAt: '2026-12-02T10:00:00.000Z',
    expiresAt: '2026-12-02T10:15:00.000Z',
    secondsLeft: 840,
    lock: null,
    macaroonId: null,
    macaroonIdHash: null,
    previousMacaroonIds: [],
    sessionKeyAddress: null,
    exact: null,
    failure: null,
    result: null,
    resultAvailable: false,
    completedAt: null,
    ...over,
  }
}

// ── 解析 ────────────────────────────────────────────────────────────────────

test('parseApprovalView：欄位對應，倒數以取得當下的剩餘秒數為準，reason 標為不可信的外部文字（長度截斷）', () => {
  const v = parseApprovalView(rawView({ reason: 'x'.repeat(1000) }), 5000)
  assert.equal(v.id, 'req_1')
  assert.equal(v.kind, 'settle402')
  assert.equal(v.status, 'PENDING')
  assert.equal(v.pricePerCall, '1000000')
  assert.equal(v.strict, true)
  assert.equal(v.secondsLeft, 840)
  assert.equal(v.fetchedAtMs, 5000)
  assert.equal(v.reason.length, 400)
  assert.equal(v.expiresAtMs, Date.parse('2026-12-02T10:15:00.000Z'))
  assert.equal(v.lock, null)
  assert.equal(v.failure, null)
  assert.equal('reasonTrusted' in v, false) // 一律不可信，不存這個欄位
})

test('parseApprovalView：鎖定、結果、失敗、exact 的欄位', () => {
  const v = parseApprovalView(
    rawView({
      status: 'DONE',
      kind: 'exact',
      provider: null,
      lock: { deviceId: DEVICE, expiresAt: '2026-12-02T10:05:00.000Z', expired: false, heldByThisDevice: true },
      exact: { payTo: PROVIDER, amount: '1000000', validBefore: 1800000300 },
      result: { http_status: 200, ok: true, transaction: '0xabc', pay_to: PROVIDER, amount: '1000000', payer: PROVIDER },
      failure: { code: 'unknown_in_flight', reason: 'boom' },
      completedAt: '2026-12-02T10:06:00.000Z',
    }),
  )
  assert.equal(v.provider, null)
  assert.equal(v.lock.heldByThisDevice, true)
  assert.equal(v.lock.expired, false)
  assert.deepEqual(v.exact, { payTo: PROVIDER, amount: '1000000', validBefore: '1800000300' })
  assert.equal(v.result.httpStatus, 200)
  assert.equal(v.result.transaction, '0xabc')
  assert.equal(v.failure.code, 'unknown_in_flight')
  assert.ok(v.completedAtMs > 0)
})

test('parseApprovalView：格式不對就拋 invalid_response，不採用不完整的資料', () => {
  const bad = (over) => assert.throws(() => parseApprovalView(rawView(over)), (e) => e instanceof ApprovalApiError && e.kind === 'invalid_response')
  bad({ status: 'WAT' })
  bad({ kind: 'other' })
  bad({ pricePerCall: '1.5' })
  bad({ pricePerCall: 1000000 })
  bad({ suggestedCap: '-1' })
  bad({ strict: 'yes' })
  bad({ secondsLeft: -1 })
  bad({ expiresAt: 'tomorrow' })
  bad({ id: '' })
  assert.throws(() => parseApprovalView(null))
  assert.throws(() => parseApprovalList({ requests: 'x' }))
  assert.equal(parseApprovalList({ requests: [rawView(), rawView({ id: 'req_2' })] }).length, 2)
})

test('parseReprobe、parseExactTypedData、parseRequirementsChanged', () => {
  const r = parseReprobe({
    request: rawView({ status: 'DEVICE_LOCKED' }),
    probe: { price: '2000000', previousPrice: '1000000', priceChanged: true, endpointChanged: true, previousEndpoint: 'https://old/', provider: { address: PROVIDER, endpointUrl: 'https://new/', stake: '5', isActive: true }, suggestedCap: '2000000' },
  })
  assert.equal(r.probe.priceChanged, true)
  assert.equal(r.probe.endpointChanged, true)
  assert.equal(r.probe.previousEndpoint, 'https://old/')
  assert.equal(r.probe.provider.endpointUrl, 'https://new/')
  assert.throws(() => parseReprobe({ request: rawView() }))

  const td = parseExactTypedData({
    request: rawView({ kind: 'exact', status: 'PREPARED' }),
    typedData: { domain: { chainId: 1 }, types: {}, primaryType: 'TransferWithAuthorization', message: { value: '1' } },
    payTo: PROVIDER,
    amount: '1000000',
    validBefore: 1800000300,
  })
  assert.equal(td.typedData.primaryType, 'TransferWithAuthorization')
  assert.equal(td.validBefore, '1800000300')
  assert.throws(() => parseExactTypedData({ request: rawView(), typedData: {}, payTo: PROVIDER, amount: '1', validBefore: 1 }))

  const rc = parseRequirementsChanged({ request: rawView({ status: 'DEVICE_LOCKED' }), previous: { amount: '1', payTo: PROVIDER }, current: { amount: '2', payTo: PROVIDER } })
  assert.equal(rc.current.amount, '2')
  assert.equal(rc.view.status, 'DEVICE_LOCKED')
  assert.equal(parseRequirementsChanged({ previous: { amount: 'x', payTo: PROVIDER }, current: { amount: '2', payTo: PROVIDER } }), null)
  assert.equal(parseRequirementsChanged({ previous: { amount: '1', payTo: PROVIDER }, current: { amount: '2', payTo: PROVIDER }, request: 5 }).view, null)
})

// ── 錯誤碼的說明 ────────────────────────────────────────────────────────────

/** 伺服器原始碼裡會出現在 API 回應或請求失敗原因的碼（Backend/agent-service/src，只讀） */
function serviceCodes() {
  const source = readFileSync(path.resolve(here, '../../../Backend/agent-service/src/payments/service.js'), 'utf8')
  const codes = new Set()
  for (const m of source.matchAll(/new ServiceError\(\d+,\s*"([A-Za-z_]+)"/g)) codes.add(m[1])
  for (const m of source.matchAll(/failRequest\(id,\s*"([A-Za-z_]+)"/g)) codes.add(m[1])
  for (const line of source.matchAll(/failureCode:[^\n]*/g)) for (const m of line[0].matchAll(/"([a-z_]+)"/g)) codes.add(m[1])
  const set = /CREDENTIAL_ERRORS = new Set\(\[([^\]]+)\]\)/.exec(source)
  for (const m of (set?.[1] ?? '').matchAll(/"([A-Za-z_]+)"/g)) codes.add(m[1])
  // 由 AgentError 直接轉成 ServiceError 碼的（e.code）
  for (const code of ['PRICE_ABOVE_POLICY', 'NO_ACCEPTABLE_PAYMENT', 'UNEXPECTED_RESPONSE']) codes.add(code)
  return Array.from(codes)
}

test('代理服務的每一個錯誤碼與失敗碼都有對應的說明（掃描伺服器原始碼；新增的碼沒有對應就會失敗）', () => {
  const codes = serviceCodes()
  assert.ok(codes.length >= 30, `只找到 ${codes.length} 個碼`)
  for (const required of ['locked_by_other_device', 'previous_credential_not_cancelled', 'price_changed', 'endpoint_changed', 'credential_cap_invalid', 'temporarily_unavailable', 'requirements_changed', 'unknown_in_flight', 'unknown_after_send']) {
    assert.ok(codes.includes(required), required)
  }
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    for (const code of codes) {
      const text = describeApprovalCode(code, { retry_after_seconds: 30, status: 'FAILED', expected: '1', actual: '2' })
      assert.ok(text && !text.includes(`（${code}）`) && !text.includes(`(${code})`), `${code} 沒有對應的說明：${text}`)
      if (lang === 'en') assert.ok(!/[㐀-鿿]/.test(text), `${code} 沒有英文：${text}`)
    }
  }
  setCurrentLang('zh-TW')
})

test('describeApprovalCode：沒有附加欄位時（例如請求的 failure.code）不會出現「?」占位字元', () => {
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    for (const code of serviceCodes()) assert.ok(!describeApprovalCode(code).includes('?'), `${lang} ${code}: ${describeApprovalCode(code)}`)
  }
  setCurrentLang('zh-TW')
})

test('describeApprovalCode：附加欄位代入句子；沒見過的碼用通用句並帶出碼', () => {
  setCurrentLang('zh-TW')
  assert.match(describeApprovalCode('previous_credential_not_cancelled', { retry_after_seconds: 30 }), /30 秒/)
  assert.match(describeApprovalCode('price_changed', { expected: '1000000', actual: '2000000' }), /1000000 → 2000000/)
  assert.match(describeApprovalCode('invalid_state', { status: 'EXECUTING' }), /EXECUTING/)
  assert.match(describeApprovalCode('rate_limited', { retry_after_seconds: 7 }), /7 秒/)
  assert.match(describeApprovalCode('something_new'), /something_new/)
  setCurrentLang('en')
  assert.match(describeApprovalCode('price_changed', { expected: '1', actual: '2' }), /1 to 2/)
  setCurrentLang('zh-TW')
})

test('describeApprovalError：代理服務的錯誤碼優先，其餘（連線、登入）交給既有的說明；Retry-After 一併帶入', () => {
  setCurrentLang('zh-TW')
  assert.match(describeApprovalError(new ApprovalApiError({ kind: 'http', status: 409, code: 'locked_by_other_device' })), /另一台裝置/)
  assert.match(describeApprovalError(new ApprovalApiError({ kind: 'http', status: 409, code: 'previous_credential_not_cancelled', details: { retry_after_seconds: 30 } })), /30 秒/)
  assert.match(describeApprovalError(new ApprovalApiError({ kind: 'http', status: 429, code: 'too_many_requests', retryAfterSeconds: 12 })), /12 秒/)
  assert.match(describeApprovalError(new ApprovalApiError({ kind: 'network' })), /連不上代理服務/)
  assert.match(describeApprovalError(new ApprovalApiError({ kind: 'unauthorized' })), /登入已失效/)
  assert.match(describeApprovalError(new AgentServiceError('timeout')), /沒有在時限內回應/)
})

test('isTransientApprovalError：連線、逾時、5xx、限流與 temporarily_unavailable 可以重試，其餘不行', () => {
  const http = (status, code) => new ApprovalApiError({ kind: 'http', status, code })
  assert.equal(isTransientApprovalError(new ApprovalApiError({ kind: 'network' })), true)
  assert.equal(isTransientApprovalError(new ApprovalApiError({ kind: 'timeout' })), true)
  assert.equal(isTransientApprovalError(http(503, 'temporarily_unavailable')), true)
  assert.equal(isTransientApprovalError(http(429, 'too_many_requests')), true)
  assert.equal(isTransientApprovalError(http(502, undefined)), true)
  assert.equal(isTransientApprovalError(http(409, 'price_changed')), false)
  assert.equal(isTransientApprovalError(http(422, 'credential_cap_invalid')), false)
  assert.equal(isTransientApprovalError(new ApprovalApiError({ kind: 'unauthorized' })), false)
  assert.equal(isTransientApprovalError(new Error('x')), false)
})

// ── 客戶端 ──────────────────────────────────────────────────────────────────

function sessionStore() {
  const store = new AgentSessionStore()
  store.set({ token: 'tok_secret', address: PROVIDER, expiresAtMs: Date.now() + 3_600_000 })
  return store
}

function fakeFetch(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    const { status = 200, body = {}, headers = {} } = handler(url, init, calls.length) ?? {}
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  }
  fn.calls = calls
  return fn
}

test('客戶端：Bearer 權杖、不帶 cookie、deviceId 進本文或查詢字串；回應解析成檢視', async () => {
  const f = fakeFetch((url) => (String(url).includes('/lock') ? { body: { request: rawView({ status: 'DEVICE_LOCKED' }) } } : { body: { request: rawView() } }))
  const api = createApprovalsClient({ baseUrl: 'https://agent.example/', store: sessionStore(), fetchImpl: f })
  const locked = await api.lock('req_1', DEVICE)
  assert.equal(locked.status, 'DEVICE_LOCKED')
  const got = await api.get('req_1', DEVICE)
  assert.equal(got.status, 'PENDING')
  const [lockCall, getCall] = f.calls
  assert.equal(lockCall.url, 'https://agent.example/console/approvals/req_1/lock')
  assert.equal(lockCall.init.method, 'POST')
  assert.equal(lockCall.init.headers.Authorization, 'Bearer tok_secret')
  assert.equal(lockCall.init.credentials, 'omit')
  assert.deepEqual(JSON.parse(lockCall.init.body), { deviceId: DEVICE })
  assert.equal(getCall.url, `https://agent.example/console/approvals/req_1?deviceId=${DEVICE}`)
  assert.equal(getCall.init.method, 'GET')
})

test('客戶端：路徑只接受合法的請求編號與 deviceId；沒有登入不送出任何請求', async () => {
  const f = fakeFetch(() => ({ body: { request: rawView() } }))
  const api = createApprovalsClient({ baseUrl: 'https://agent.example', store: sessionStore(), fetchImpl: f })
  await assert.rejects(api.get('../../etc', DEVICE), (e) => e.code === 'not_found')
  await assert.rejects(api.lock('req_1', 'short'), /deviceId/)
  assert.equal(f.calls.length, 0)
  const anonymous = createApprovalsClient({ baseUrl: 'https://agent.example', store: new AgentSessionStore(), fetchImpl: f })
  await assert.rejects(anonymous.list(), (e) => e instanceof AgentServiceError && e.kind === 'unauthorized')
  assert.equal(f.calls.length, 0)
})

test('客戶端：錯誤回應保留碼與附加欄位；401 清掉登入狀態；Retry-After', async () => {
  const store = sessionStore()
  const f = fakeFetch((url) => {
    if (String(url).includes('/reprobe')) return { status: 409, body: { error: 'locked_by_other_device', error_description: '中文說明', lock_expires_at: '2026-12-02T10:05:00.000Z' } }
    if (String(url).includes('/deliver')) return { status: 409, body: { error: 'price_changed', expected: '1', actual: '2' } }
    if (String(url).includes('/typed-data')) return { status: 429, body: { error: 'too_many_requests' }, headers: { 'retry-after': '12' } }
    return { status: 401, body: { error: 'unauthorized' } }
  })
  const api = createApprovalsClient({ baseUrl: 'https://agent.example', store, fetchImpl: f })
  await assert.rejects(api.reprobe('req_1', DEVICE), (e) => e instanceof ApprovalApiError && e.code === 'locked_by_other_device' && e.status === 409 && e.details.lock_expires_at === '2026-12-02T10:05:00.000Z' && !('error_description' in e.details))
  await assert.rejects(api.deliver('req_1', DEVICE, { macaroonId: 'x', paymentPayload: {}, grant: {} }), (e) => e.code === 'price_changed' && e.details.expected === '1' && e.details.actual === '2')
  await assert.rejects(api.exactTypedData('req_1', DEVICE), (e) => e.retryAfterSeconds === 12)
  assert.notEqual(store.get(), null)
  await assert.rejects(api.list(), (e) => e.kind === 'unauthorized')
  assert.equal(store.get(), null)
})

test('客戶端：deliver 與 exact/submit 的本文帶 deviceId、憑證與授權；reject 回傳警告', async () => {
  const f = fakeFetch((url) => (String(url).includes('/reject') ? { body: { request: rawView({ status: 'REJECTED' }), warning: 'credential stays locked' } } : { status: 202, body: { request: rawView({ status: 'EXECUTING' }), execution: 'started' } }))
  const api = createApprovalsClient({ baseUrl: 'https://agent.example', store: sessionStore(), fetchImpl: f })
  const body = { macaroonId: 'u', paymentPayload: { a: 1 }, grant: { grant: { macaroonId: '0x', sessionKey: '0x', expiresAt: '1' }, signature: '0xsig' }, expiresAt: 5, maxCap: '1000000' }
  const v = await api.deliver('req_1', DEVICE, body)
  assert.equal(v.status, 'EXECUTING')
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { deviceId: DEVICE, ...body })
  await api.exactSubmit('req_1', DEVICE, { authorization: { nonce: '0x1' }, signature: '0xsig' })
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { deviceId: DEVICE, authorization: { nonce: '0x1' }, signature: '0xsig' })
  const rejected = await api.reject('req_1')
  assert.equal(rejected.view.status, 'REJECTED')
  assert.equal(rejected.warning, 'credential stays locked')
})

// ── deviceId ────────────────────────────────────────────────────────────────

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = String(v)) }
}

test('generateDeviceId：32 字元的字母與數字，符合伺服器的 8–64 字元規則，不重複', () => {
  const seen = new Set()
  for (let i = 0; i < 50; i++) {
    const id = generateDeviceId()
    assert.match(id, /^[A-Za-z0-9_-]{8,64}$/)
    assert.equal(id.length, 32)
    seen.add(id)
  }
  assert.equal(seen.size, 50)
  // 取樣偏差：位元組 >= 248 的會被丟棄
  const fixed = generateDeviceId((bytes) => bytes.fill(255).map((b, i) => (i % 2 === 0 ? 255 : 3)))
  assert.equal(fixed.length, 32)
  assert.ok(/^D+$/.test(fixed)) // 3 % 62 = 3 → 'D'
})

test('readOrCreateDeviceId：產生後存進 localStorage，之後沿用；內容不合規格就換掉', () => {
  resetMemoryDeviceIdForTests()
  const storage = memoryStorage()
  const a = readOrCreateDeviceId(storage)
  assert.equal(storage.data[DEVICE_ID_KEY], a)
  assert.equal(readOrCreateDeviceId(storage), a)
  const bad = memoryStorage({ [DEVICE_ID_KEY]: 'short' })
  const b = readOrCreateDeviceId(bad)
  assert.notEqual(b, 'short')
  assert.equal(bad.data[DEVICE_ID_KEY], b)
  const injected = memoryStorage({ [DEVICE_ID_KEY]: '<script>alert(1)</script>' })
  assert.match(readOrCreateDeviceId(injected), /^[A-Za-z0-9_-]{8,64}$/)
})

test('readOrCreateDeviceId：儲存空間不能用（讀、寫都丟例外或沒有）時不拋錯，同一個頁面載入期間沿用同一個', () => {
  resetMemoryDeviceIdForTests()
  const broken = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('blocked')
    },
  }
  const a = readOrCreateDeviceId(broken)
  assert.match(a, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(readOrCreateDeviceId(broken), a)
  assert.equal(readOrCreateDeviceId(null), a)
  resetMemoryDeviceIdForTests()
})

// ── 偏好 ────────────────────────────────────────────────────────────────────

test('核准後自動登出 Privy：預設開啟，只有明確存成關閉才關；儲存空間壞掉時維持預設', () => {
  assert.equal(readAutoLogout(memoryStorage()), true)
  assert.equal(readAutoLogout(null), true)
  const storage = memoryStorage()
  assert.equal(writeAutoLogout(false, storage), true)
  assert.equal(storage.data[AUTO_LOGOUT_KEY], '0')
  assert.equal(readAutoLogout(storage), false)
  assert.equal(writeAutoLogout(true, storage), true)
  assert.equal(readAutoLogout(storage), true)
  assert.equal(readAutoLogout(memoryStorage({ [AUTO_LOGOUT_KEY]: 'garbage' })), true)
  const broken = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('blocked')
    },
  }
  assert.equal(readAutoLogout(broken), true)
  assert.equal(writeAutoLogout(false, broken), false)
  assert.equal(writeAutoLogout(false, null), false)
})

test('hasEvidenceBundle：只有已結束、有憑證編號的 settle402 才有證據包；exact 與還在進行中的沒有', () => {
  const ID = '11111111-2222-4333-8444-555555555555'
  for (const status of ['DONE', 'FAILED', 'UNKNOWN']) assert.equal(hasEvidenceBundle({ kind: 'settle402', status, macaroonId: ID }), true, status)
  for (const status of ['PENDING', 'DEVICE_LOCKED', 'PREPARED', 'CREDENTIAL_ISSUED', 'EXECUTING', 'EXPIRED', 'REJECTED']) assert.equal(hasEvidenceBundle({ kind: 'settle402', status, macaroonId: ID }), false, status)
  assert.equal(hasEvidenceBundle({ kind: 'settle402', status: 'DONE', macaroonId: null }), false)
  assert.equal(hasEvidenceBundle({ kind: 'exact', status: 'DONE', macaroonId: ID }), false)
})

test('核准後自動登出 Privy：沒存過時用 fallback（手機主畫面 App 預設關閉）；明確存過的偏好優先', () => {
  assert.equal(readAutoLogout(memoryStorage(), false), false)
  assert.equal(readAutoLogout(null, false), false)
  assert.equal(readAutoLogout(memoryStorage({ [AUTO_LOGOUT_KEY]: 'garbage' }), false), false)
  assert.equal(readAutoLogout(memoryStorage({ [AUTO_LOGOUT_KEY]: '1' }), false), true, '使用者明確開啟過')
  assert.equal(readAutoLogout(memoryStorage({ [AUTO_LOGOUT_KEY]: '0' }), true), false, '使用者明確關閉過')
  const broken = {
    getItem() {
      throw new Error('blocked')
    },
  }
  assert.equal(readAutoLogout(broken, false), false)
})

test('autoLogoutDefault：只有手機主畫面的 App（standalone 且 iOS 或觸控為主）預設關閉', () => {
  const media = (matches) => (q) => ({ matches: matches.includes(q) })
  const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', maxTouchPoints: 5 }
  const android = { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130', maxTouchPoints: 5 }
  const desktop = { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130', maxTouchPoints: 0 }
  // iOS 主畫面 App（navigator.standalone）
  assert.equal(autoLogoutDefault({ navigator: { ...iphone, standalone: true }, window: { matchMedia: media([]) } }), false)
  // iOS 的 Safari 分頁：預設開啟
  assert.equal(autoLogoutDefault({ navigator: iphone, window: { matchMedia: media([]) } }), true)
  // Android 安裝的 PWA
  assert.equal(autoLogoutDefault({ navigator: android, window: { matchMedia: media(['(display-mode: standalone)', '(pointer: coarse)']) } }), false)
  // Android 的 Chrome 分頁
  assert.equal(autoLogoutDefault({ navigator: android, window: { matchMedia: media(['(pointer: coarse)']) } }), true)
  // 電腦上安裝的 PWA（滑鼠為主）：瀏覽器代理可能操作，預設開啟
  assert.equal(autoLogoutDefault({ navigator: desktop, window: { matchMedia: media(['(display-mode: standalone)']) } }), true)
  // 電腦的瀏覽器、判斷不了、matchMedia 丟錯：預設開啟
  assert.equal(autoLogoutDefault({ navigator: desktop, window: { matchMedia: media([]) } }), true)
  assert.equal(autoLogoutDefault({ navigator: undefined, window: undefined }), true)
  const throwing = () => {
    throw new Error('no matchMedia')
  }
  assert.equal(autoLogoutDefault({ navigator: android, window: { matchMedia: throwing } }), true)
})
