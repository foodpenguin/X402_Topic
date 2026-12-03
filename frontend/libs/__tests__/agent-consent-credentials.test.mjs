import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { privateKeyToAccount } from 'viem/accounts'
import {
  AgentServiceError,
  AgentSessionStore,
  checkConsentRedirect,
  createAgentServiceClient,
  describeAgentServiceError,
  parseCredentials,
  parseOAuthRequest,
  vetConsentRedirect,
} from '../agent-service.ts'
import { setCurrentLang } from '../i18n.ts'

after(() => setCurrentLang('zh-TW'))

// 這個檔案補兩件事（與 agent-service.test.mjs 互補）：
//   1. OAuth 同意頁的轉址順序：代理服務的 consent 一呼叫就消耗請求，所以前端必須「先」用
//      GET /console/oauth/request/:id 取得的 redirect_uri 做白名單檢查，不通過就不呼叫 consent；同意後再核對回傳的網址。
//   2. 憑證清單與證據的客戶端（GET /console/credentials、/console/credentials/:id/evidence）。

const CJK = /[㐀-鿿]/
// 公開的測試金鑰（0x01 重複 32 次），沒有任何價值
const account = privateKeyToAccount(`0x${'01'.repeat(32)}`)

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const r = await handler(String(url), init)
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } })
  }
  return { impl, calls }
}

function newStore() {
  const store = new AgentSessionStore()
  store.set({ token: 'x402c_tok', address: account.address, expiresAtMs: 10_000_000 })
  return store
}

function consentRequest(overrides = {}) {
  return parseOAuthRequest({
    requestId: 'req_1',
    client: { id: 'c1', name: 'Claude', redirectHost: 'claude.ai', createdAt: '2026-12-02T12:00:00.000Z' },
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    resource: 'https://agent.example.com/mcp',
    expiresAt: '2026-12-02T12:10:00.000Z',
    ...overrides,
  })
}

// ── 轉址順序 ────────────────────────────────────────────────────────────────

test('consent：redirect_uri 不在白名單時完全不送出請求（同意與拒絕都一樣），請求不會被消耗', async () => {
  const f = fakeFetch(() => ({ body: { redirect_url: 'https://claude.ai/api/mcp/auth_callback?code=abc', approved: true } }))
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store: newStore(), fetchImpl: f.impl, now: () => 1_000 })
  for (const redirectUri of [
    'https://evil.example.com/callback',
    'https://claude.ai.evil.example.com/api/mcp/auth_callback',
    'https://claude.ai:444/api/mcp/auth_callback',
    'https://user:pw@claude.ai/api/mcp/auth_callback',
    'http://claude.ai/api/mcp/auth_callback',
    'http://[::1]:3000/cb',
    'myapp://callback',
    'javascript:alert(1)',
  ]) {
    for (const approve of [true, false]) {
      await assert.rejects(
        client.consent(consentRequest({ redirectUri }), approve),
        (e) => e instanceof AgentServiceError && e.kind === 'redirect_blocked' && e.code === 'before_consent',
        `${redirectUri} approve=${approve}`
      )
    }
  }
  assert.equal(f.calls.length, 0, '轉址不在白名單時，不得送出任何請求（consent 一呼叫請求就被消耗）')
  // 通過白名單才送出 consent，而且只送出這一次
  const ok = await client.consent(consentRequest(), true)
  assert.equal(f.calls.length, 1)
  assert.equal(new URL(f.calls[0].url).pathname, '/console/oauth/consent')
  assert.equal(ok.approved, true)
})

test('consent：同意後回傳的 redirect_url 必須與事先檢查過的 redirect_uri 一致，否則不給網址', async () => {
  const store = newStore()
  const mk = (redirect_url, approved = true) =>
    createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: fakeFetch(() => ({ body: { redirect_url, approved } })).impl, now: () => 1_000 })
  const base = 'https://claude.ai/api/mcp/auth_callback'
  // 一致：伺服器只在後面加 code 與 state
  assert.equal((await mk(`${base}?code=abc&state=s`).consent(consentRequest(), true)).redirectUrl, `${base}?code=abc&state=s`)
  // 拒絕：error 與 error_description
  const denied = await mk(`${base}?error=access_denied&error_description=x&state=s`, false).consent(consentRequest(), false)
  assert.equal(denied.approved, false)
  // 別的主機、路徑、埠，夾帶 fragment，多出不認得的參數：都不給網址（請求此時已消耗，只是不前往）
  for (const bad of [
    'https://claude.ai/api/mcp/other?code=abc',
    `${base}/?code=abc`,
    'https://evil.example.com/api/mcp/auth_callback?code=abc',
    'http://localhost:9999/api/mcp/auth_callback?code=abc',
    `${base}?code=abc#frag`,
    `${base}?code=abc&redirect=https://evil.example.com`,
    `${base}?code=abc&next=%2Fx`,
  ]) {
    await assert.rejects(mk(bad).consent(consentRequest(), true), (e) => e.kind === 'redirect_blocked', bad)
  }
  // 伺服器回報的結果與使用者按的不一致（按拒絕卻回已同意，或相反）：不前往
  await assert.rejects(mk(`${base}?code=abc`, true).consent(consentRequest(), false), (e) => e.kind === 'invalid_response')
  await assert.rejects(mk(`${base}?error=access_denied`, false).consent(consentRequest(), true), (e) => e.kind === 'invalid_response')
  await assert.rejects(mk(`${base}?code=abc`, null).consent(consentRequest(), true), (e) => e.kind === 'invalid_response')
})

test('checkConsentRedirect：redirect_uri 原有的查詢參數要原樣保留，伺服器只能另外加 code、state、error、error_description', () => {
  const vetted = 'http://localhost:54321/callback?session=abc&x=1'
  assert.equal(checkConsentRedirect(`${vetted}&code=c1&state=s`, vetted), `${vetted}&code=c1&state=s`)
  const denied = 'http://localhost:54321/callback?x=1&session=abc&error=access_denied&error_description=d'
  assert.equal(checkConsentRedirect(denied, vetted), denied)
  for (const bad of [
    'http://localhost:54321/callback?session=abc&code=c1',
    'http://localhost:54321/callback?session=evil&x=1&code=c1',
    'http://localhost:54321/callback?session=abc&x=1&x=2&code=c1',
    'http://localhost:54321/callback?session=abc&x=1&code=c1&extra=1',
  ]) {
    assert.throws(() => checkConsentRedirect(bad, vetted), (e) => e.kind === 'redirect_blocked', bad)
  }
  // 事先檢查過的網址本身就不在白名單：即使兩邊一模一樣也不放行
  assert.throws(() => checkConsentRedirect('https://evil.example.com/cb?code=a', 'https://evil.example.com/cb'), (e) => e.kind === 'redirect_blocked')
})

test('vetConsentRedirect：只放行白名單內的 redirect_uri，並原樣回傳', () => {
  assert.equal(vetConsentRedirect('https://claude.ai/api/mcp/auth_callback'), 'https://claude.ai/api/mcp/auth_callback')
  assert.equal(vetConsentRedirect('http://127.0.0.1:8080/cb?a=1'), 'http://127.0.0.1:8080/cb?a=1')
  for (const bad of ['https://evil.example.com/cb', '', 'not a url', undefined, null, 5]) {
    assert.throws(() => vetConsentRedirect(bad), (e) => e instanceof AgentServiceError && e.kind === 'redirect_blocked' && e.code === 'before_consent', String(bad))
  }
})

test('redirect_blocked 的說明：轉址前（沒有消耗請求）與轉址後（已消耗）兩種句子不同，英文不含中文', () => {
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    const before = describeAgentServiceError(new AgentServiceError('redirect_blocked', { code: 'before_consent' }))
    const after = describeAgentServiceError(new AgentServiceError('redirect_blocked'))
    assert.notEqual(before, after)
    if (lang === 'en') {
      assert.ok(!CJK.test(before) && !CJK.test(after), `${before} / ${after}`)
      assert.match(before, /not consumed/)
    }
  }
  setCurrentLang('zh-TW')
})

// ── 憑證清單與證據 ──────────────────────────────────────────────────────────

const UUID = '8f14e45f-ceea-4e67-9a2b-1d2c3b4a5f60'
const ROW = {
  macaroon_id: UUID,
  macaroon_id_hash: `0x${'ab'.repeat(32)}`,
  provider: '0x00000000000000000000000000000000000000aa',
  state: 'key_destroyed',
  reason: 'expired',
  strict: true,
  price_per_call: '1000',
  max_lock: '5000000',
  spent: '3000',
  calls: 3,
  expires_at: '2026-12-02T12:00:00.000Z',
  request_id: 'r'.repeat(22),
  key_destroyed_at: '2026-12-02T13:00:00.000Z',
  deactivated_at: null,
}

test('解析憑證清單：欄位、金額字串、未知的狀態保留；格式不對就拒絕', () => {
  const second = { ...ROW, macaroon_id: `0x${'cd'.repeat(32)}`, state: 'something_new', request_id: undefined, key_destroyed_at: null, expires_at: null }
  const [c, d] = parseCredentials({ credentials: [ROW, second] })
  assert.equal(c.macaroonId, UUID)
  assert.equal(c.state, 'key_destroyed')
  assert.equal(c.spent, '3000')
  assert.equal(c.calls, 3)
  assert.equal(c.strict, true)
  assert.equal(c.expiresAtMs, Date.parse('2026-12-02T12:00:00.000Z'))
  assert.equal(c.keyDestroyedAtMs, Date.parse('2026-12-02T13:00:00.000Z'))
  assert.equal(c.deactivatedAtMs, null)
  assert.equal(d.state, 'something_new')
  assert.equal(d.requestId, null)
  assert.equal(d.expiresAtMs, null)
  assert.deepEqual(parseCredentials({ credentials: [] }), [])
  for (const bad of [
    null,
    {},
    { credentials: 'x' },
    { credentials: [null] },
    { credentials: [{ ...ROW, macaroon_id: 'nope' }] },
    { credentials: [{ ...ROW, spent: '-1' }] },
    { credentials: [{ ...ROW, spent: 5 }] },
    { credentials: [{ ...ROW, calls: 1.5 }] },
    { credentials: [{ ...ROW, expires_at: 'x' }] },
  ]) {
    assert.throws(() => parseCredentials(bad), (e) => e instanceof AgentServiceError && e.kind === 'invalid_response', JSON.stringify(bad))
  }
})

test('客戶端：列出憑證與取得證據，帶 Bearer、不帶 cookie；編號格式不對不送出請求', async () => {
  const f = fakeFetch((url) => (url.endsWith('/console/credentials') ? { body: { credentials: [ROW] } } : { body: { version: 'settle402-agent-evidence-v1', macaroonId: UUID } }))
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store: newStore(), fetchImpl: f.impl, now: () => 1_000 })
  const list = await client.listCredentials()
  assert.equal(list.length, 1)
  const ev = await client.getCredentialEvidence(UUID)
  assert.equal(ev.macaroonId, UUID)
  assert.deepEqual(
    f.calls.map((c) => new URL(c.url).pathname),
    ['/console/credentials', `/console/credentials/${UUID}/evidence`]
  )
  assert.ok(f.calls.every((c) => c.init.headers.Authorization === 'Bearer x402c_tok' && c.init.credentials === 'omit'))
  const before = f.calls.length
  for (const bad of ['../x', 'abc', '0x12', `${UUID}/../../x`, '']) {
    await assert.rejects(client.getCredentialEvidence(bad), (e) => e.kind === 'http' && e.status === 404)
  }
  assert.equal(f.calls.length, before)
  // 證據不是 JSON 物件
  const bad = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store: newStore(), fetchImpl: fakeFetch(() => ({ body: [1] })).impl, now: () => 1_000 })
  await assert.rejects(bad.getCredentialEvidence(UUID), (e) => e.kind === 'invalid_response')
})
