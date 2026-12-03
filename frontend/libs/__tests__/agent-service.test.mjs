import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  AgentServiceError,
  AgentSessionStore,
  buildLoginMessage,
  buildSiweMessage,
  checkConsentRedirect,
  checkNonceInfo,
  clientKind,
  createAgentServiceClient,
  describeAgentServiceError,
  endAgentSession,
  sessionEndAction,
  isAllowedRedirect,
  mcpConnectorUrl,
  parseClients,
  parseNonceResponse,
  parseOAuthRequest,
  resolveLoadState,
  SIWE_STATEMENT,
  startLoadState,
  usableSession,
  walletIsGone,
} from '../agent-service.ts'
import { parseAgentServiceUrl, parseAppConfig } from '../config.ts'
import { setCurrentLang } from '../i18n.ts'

after(() => setCurrentLang('zh-TW'))

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(path.join(here, 'fixtures/agent-siwe-vectors.json'), 'utf8'))
const CJK = /[㐀-鿿]/

// 代理服務是 CommonJS、只依賴 ethers；它的依賴沒有安裝時（例如只裝了 frontend 的 CI）略過對拍，固定向量仍會執行。
const agentRoot = path.resolve(here, '../../../Backend/agent-service')
const requireService = createRequire(path.join(agentRoot, 'package.json'))
let service = null
try {
  service = {
    message: requireService('./src/siwe/message.js'),
    helpers: requireService('./test/helpers.js'),
  }
} catch {
  service = null
}
const skipLive = service === null ? '代理服務的相依套件沒有安裝（Backend/agent-service 需要 npm install）' : false

// 公開的測試金鑰（0x01 重複 32 次），沒有任何價值
const account = privateKeyToAccount(`0x${'01'.repeat(32)}`)
const EXPECTED = { host: 'console.example.com', origin: 'https://console.example.com', chainId: 84532 }
const INFO = { nonce: 'abcdef0123456789abcdef0123456789', domain: 'console.example.com', uri: 'https://console.example.com', chainId: 84532 }
const NOW = new Date('2026-12-02T12:00:00.000Z')

// ── SIWE 訊息 ───────────────────────────────────────────────────────────────

test('SIWE：固定向量與代理服務的 buildSiweMessage 逐字相同', () => {
  assert.ok(FIXTURE.cases.length >= 3)
  for (const c of FIXTURE.cases) {
    assert.equal(buildSiweMessage({ ...c.fields, address: getAddress(c.fields.address) }), c.message, c.name)
  }
})

test('SIWE：位址必須是 EIP-55、任何欄位含換行就拒絕', () => {
  const f = FIXTURE.cases[0].fields
  assert.throws(() => buildSiweMessage({ ...f, address: f.address.toLowerCase() }), /EIP-55/)
  assert.throws(() => buildSiweMessage({ ...f, statement: 'a\nb' }), /換行/)
  assert.throws(() => buildSiweMessage({ ...f, nonce: 'abc\r\ndef01234' }), /換行/)
  assert.throws(() => buildSiweMessage({ ...f, uri: 'https://a.example\nhttps://b.example' }), /換行/)
})

test('buildLoginMessage：用這個網站自己的 origin 組訊息，有效期 10 分鐘、LF 換行、EIP-55 位址', () => {
  const lower = account.address.toLowerCase()
  const { message, issuedAt, expirationTime } = buildLoginMessage({ info: INFO, address: lower, expected: EXPECTED, now: NOW })
  assert.equal(issuedAt, '2026-12-02T12:00:00.000Z')
  assert.equal(expirationTime, '2026-12-02T12:10:00.000Z')
  assert.ok(!message.includes('\r'))
  const lines = message.split('\n')
  assert.equal(lines[0], 'console.example.com wants you to sign in with your Ethereum account:')
  assert.equal(lines[1], getAddress(lower))
  assert.equal(lines[3], SIWE_STATEMENT)
  assert.ok(!/[^\x20-\x7e\n]/.test(message), '簽名內容只含 ASCII，錢包不會因字型顯示成亂碼')
  assert.ok(lines.includes('Expiration Time: 2026-12-02T12:10:00.000Z'))
  assert.ok(lines.includes('Chain ID: 84532'))
})

test('buildLoginMessage：有效期超過 1 小時或不是正數就拒絕', () => {
  const args = { info: INFO, address: account.address, expected: EXPECTED, now: NOW }
  assert.throws(() => buildLoginMessage({ ...args, validityMs: 3_600_001 }), /1 小時/)
  assert.throws(() => buildLoginMessage({ ...args, validityMs: 0 }), /1 小時/)
  assert.doesNotThrow(() => buildLoginMessage({ ...args, validityMs: 3_600_000 }))
})

test('核對 nonce 回應：domain、uri、chainId 任何一項與本站不符都不簽名', () => {
  assert.doesNotThrow(() => checkNonceInfo(INFO, EXPECTED))
  for (const [bad, code] of [
    [{ domain: 'evil.example.com' }, 'domain'],
    [{ domain: 'console.example.com:8443' }, 'domain'],
    [{ uri: 'https://evil.example.com' }, 'uri'],
    [{ uri: 'http://console.example.com' }, 'uri'],
    [{ uri: 'not a url' }, 'uri'],
    [{ chainId: 1 }, 'chain'],
  ]) {
    assert.throws(
      () => buildLoginMessage({ info: { ...INFO, ...bad }, address: account.address, expected: EXPECTED, now: NOW }),
      (e) => e instanceof AgentServiceError && e.kind === 'siwe_mismatch' && e.code === code
    )
  }
})

test('解析 nonce 回應：格式不對就拒絕', () => {
  assert.deepEqual(parseNonceResponse({ nonce: INFO.nonce, domain: INFO.domain, uri: INFO.uri, chainId: 84532, version: '1', expiresAt: '2026-12-02T12:10:00.000Z' }), INFO)
  for (const bad of [null, [], {}, { ...INFO, nonce: 'short' }, { ...INFO, nonce: 'abc def 12345' }, { ...INFO, chainId: '84532' }, { ...INFO, chainId: 0 }, { ...INFO, version: '2' }, { ...INFO, domain: '' }]) {
    assert.throws(() => parseNonceResponse(bad), (e) => e instanceof AgentServiceError && e.kind === 'invalid_response', JSON.stringify(bad))
  }
})

test('與代理服務的 parseSiweMessage 對拍：組出的訊息解析回來欄位一致', { skip: skipLive }, () => {
  const { parseSiweMessage, buildSiweMessage: serviceBuild } = service.message
  const { message } = buildLoginMessage({ info: INFO, address: account.address, expected: EXPECTED, now: NOW })
  const parsed = parseSiweMessage(message)
  assert.equal(parsed.domain, INFO.domain)
  assert.equal(parsed.address, account.address)
  assert.equal(parsed.statement, SIWE_STATEMENT)
  assert.equal(parsed.uri, INFO.uri)
  assert.equal(parsed.version, '1')
  assert.equal(parsed.chainId, 84532)
  assert.equal(parsed.nonce, INFO.nonce)
  assert.equal(parsed.issuedAt, '2026-12-02T12:00:00.000Z')
  assert.equal(parsed.expirationTime, '2026-12-02T12:10:00.000Z')
  assert.equal(parsed.notBefore, null)
  assert.deepEqual(parsed.resources, [])
  // 逐字相同
  assert.equal(message, serviceBuild({ ...parsed, address: parsed.address }))
  // 各種固定向量
  for (const c of FIXTURE.cases) {
    const p = parseSiweMessage(buildSiweMessage({ ...c.fields, address: getAddress(c.fields.address) }))
    assert.equal(p.domain, c.fields.domain)
    assert.equal(p.chainId, c.fields.chainId)
  }
})

// ── 轉址的檢查 ──────────────────────────────────────────────────────────────

test('isAllowedRedirect：只放行 claude.ai（https）與 loopback（http 的 localhost、127.0.0.1）', () => {
  for (const ok of [
    'https://claude.ai/api/mcp/auth_callback?code=abc&state=xyz',
    'https://claude.ai/api/mcp/auth_callback',
    'http://localhost:54321/callback?code=abc',
    'http://127.0.0.1:8080/cb',
    'http://localhost/cb',
  ]) {
    assert.equal(isAllowedRedirect(ok), true, ok)
  }
  for (const bad of [
    'https://evil.example.com/api/mcp/auth_callback',
    'https://claude.ai.evil.example.com/api/mcp/auth_callback',
    'https://evilclaude.ai/api/mcp/auth_callback',
    'https://claude.ai@evil.example.com/api/mcp/auth_callback',
    'https://claude.ai:444/api/mcp/auth_callback',
    'https://user:pw@claude.ai/api/mcp/auth_callback',
    'http://claude.ai/api/mcp/auth_callback',
    'https://localhost/cb',
    'https://127.0.0.1/cb',
    'http://[::1]:3000/cb',
    'http://localhost.evil.example.com/cb',
    'http://127.0.0.1.evil.example.com/cb',
    'http://user@localhost:3000/cb',
    'javascript:alert(1)',
    'data:text/html,hi',
    'myapp://callback',
    '//claude.ai/x',
    '',
    'not a url',
  ]) {
    assert.equal(isAllowedRedirect(bad), false, bad)
  }
})

test('checkConsentRedirect：必須在允許範圍內，而且與顯示給使用者的 redirect_uri 同 origin 與路徑', () => {
  const shown = 'https://claude.ai/api/mcp/auth_callback'
  assert.equal(checkConsentRedirect(`${shown}?code=abc&state=s`, shown), `${shown}?code=abc&state=s`)
  const loop = 'http://localhost:54321/callback'
  assert.equal(checkConsentRedirect(`${loop}?error=access_denied`, loop), `${loop}?error=access_denied`)
  for (const [got, show] of [
    ['https://evil.example.com/x?code=a', shown],
    ['https://claude.ai/other/path?code=a', shown],
    ['http://localhost:9999/callback?code=a', loop],
    ['http://127.0.0.1:54321/callback?code=a', loop],
    [null, shown],
    [123, shown],
    ['https://claude.ai/api/mcp/auth_callback?code=a', 'not a url'],
  ]) {
    assert.throws(() => checkConsentRedirect(got, show), (e) => e instanceof AgentServiceError && e.kind === 'redirect_blocked', String(got))
  }
})

test('clientKind：只分得出 claude.ai 與本機', () => {
  assert.equal(clientKind('claude.ai'), 'claude-web')
  assert.equal(clientKind('localhost'), 'loopback')
  assert.equal(clientKind('127.0.0.1'), 'loopback')
  assert.equal(clientKind('evil.example.com'), 'other')
})

// ── 回應的解析 ──────────────────────────────────────────────────────────────

test('解析授權請求與客戶端清單', () => {
  const r = parseOAuthRequest({
    requestId: 'req_1',
    client: { id: 'c1', name: 'Claude', nameTrusted: true, redirectHost: 'claude.ai', createdAt: '2026-12-02T12:00:00.000Z' },
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    resource: null,
    expiresAt: '2026-12-02T12:10:00.000Z',
  })
  assert.equal(r.client.name, 'Claude')
  assert.equal(r.resource, null)
  assert.equal(r.client.createdAtMs, Date.parse('2026-12-02T12:00:00.000Z'))
  assert.throws(() => parseOAuthRequest({ requestId: 'x' }), AgentServiceError)

  const list = parseClients({
    clients: [
      { id: 'c1', redirectHost: 'claude.ai', name: null, nameTrusted: false, createdAt: '2026-12-02T12:00:00.000Z', lastUsedAt: null, firstAuthorizedAt: '2026-12-02T12:00:00.000Z', lastAuthorizedAt: '2026-12-02T12:00:00.000Z', activeAuthorizations: 1, status: 'active' },
    ],
  })
  assert.equal(list[0].status, 'active')
  assert.equal(list[0].lastUsedAtMs, null)
  assert.throws(() => parseClients({ clients: [{ ...list[0], status: 'weird' }] }), AgentServiceError)
  assert.throws(() => parseClients({}), AgentServiceError)
})

// ── 登入狀態 ────────────────────────────────────────────────────────────────

test('usableSession：到期、帳戶不同、沒有登入都不可用', () => {
  const s = { token: 'x402c_abc', address: account.address, expiresAtMs: 10_000_000 }
  assert.equal(usableSession(s, account.address, 1_000), s)
  assert.equal(usableSession(s, account.address.toLowerCase(), 1_000), s, '地址比對不分大小寫')
  assert.equal(usableSession(s, null, 1_000), s, '錢包尚未連線時只看到期')
  assert.equal(usableSession(s, '0x' + '22'.repeat(20), 1_000), null)
  assert.equal(usableSession(s, account.address, 10_000_000), null)
  assert.equal(usableSession(s, account.address, 9_996_000), null, '快到期（5 秒內）就視為失效')
  assert.equal(usableSession(null, account.address, 1), null)
})

test('usableSession：錢包已登出或斷線（walletGone）時，即使權杖沒到期、帳戶沒換也不可用；錢包還在載入時照舊只看到期', () => {
  const s = { token: 'x402c_abc', address: account.address, expiresAtMs: 10_000_000 }
  // 舊行為：錢包為 null 一律當成「尚未連線」而保留登入，Privy 登出後同一個分頁仍是已登入
  assert.equal(usableSession(s, null, 1_000, true), null)
  assert.equal(usableSession(s, account.address, 1_000, true), null)
  assert.equal(usableSession(s, null, 1_000, false), s)
  assert.equal(usableSession(s, null, 1_000), s)
})

test('walletIsGone：只有 disconnected 與 no-wallet 算錢包已經不在；loading 與 unavailable 不算（不能因為還在載入就登出）', () => {
  assert.equal(walletIsGone('disconnected'), true)
  assert.equal(walletIsGone('no-wallet'), true)
  assert.equal(walletIsGone('loading'), false)
  assert.equal(walletIsGone('unavailable'), false)
  assert.equal(walletIsGone('connected'), false)
})

test('endAgentSession：先同步清掉 store，再依序通知代理服務停止推播、撤銷權杖；兩者失敗都不拋錯', async () => {
  const store = new AgentSessionStore()
  const s = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  store.set(s)
  const order = []
  let storeAtRelease = 'unset'
  const p = endAgentSession({
    session: s,
    store,
    releasePush: async (token) => {
      storeAtRelease = store.get()
      order.push(['release', token])
      throw new Error('network down')
    },
    revoke: async (x) => {
      order.push(['revoke', x.token])
      throw new Error('network down')
    },
  })
  assert.equal(store.get(), null, '同步清掉：所有元件立刻看到未登入')
  await p
  assert.equal(storeAtRelease, null)
  assert.deepEqual(order, [['release', 'tok-A'], ['revoke', 'tok-A']])
})

test('sessionEndAction：換帳戶時結束登入並釋放推播；錢包登出（含核准後自動登出 Privy）只結束登入、保留推播訂閱', () => {
  const s = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  const other = '0x' + '22'.repeat(20)
  assert.deepEqual(sessionEndAction(s, other, false), { releasePush: true })
  assert.deepEqual(sessionEndAction(s, null, true), { releasePush: false }, '登出後下一筆待簽請求仍要收得到通知')
  assert.equal(sessionEndAction(s, account.address, false), null, '同一個帳戶')
  assert.equal(sessionEndAction(s, account.address.toLowerCase(), false), null, '大小寫不同仍是同一個帳戶')
  assert.equal(sessionEndAction(s, null, false), null, '錢包還在載入')
  assert.equal(sessionEndAction(null, other, true), null, '沒有登入')
})

test('核准流程交付後自動登出 Privy（keepThroughWalletLogout）：標記期間錢包登出不結束登入；標記取消後照常結束；換帳戶仍結束', () => {
  const s = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  const other = '0x' + '22'.repeat(20)
  // 自動登出、流程還在輪詢：不結束、登入仍可用
  assert.equal(sessionEndAction(s, null, true, true), null)
  assert.equal(usableSession(s, null, 0, true, true), s)
  // 使用者自己登出，或流程停下後取消標記：結束登入（不撤推播）、登入不可用
  assert.deepEqual(sessionEndAction(s, null, true, false), { releasePush: false })
  assert.equal(usableSession(s, null, 0, true, false), null)
  // 標記不影響換帳戶
  assert.deepEqual(sessionEndAction(s, other, false, true), { releasePush: true })
  assert.equal(usableSession(s, other, 0, false, true), null)
})

test('AgentSessionStore：保留標記只對標記當下的權杖有效；新登入、清除、releaseKeep 都會取消', () => {
  const store = new AgentSessionStore()
  const a = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  const b = { token: 'tok-B', address: account.address, expiresAtMs: 10_000_000 }
  store.keepThroughWalletLogout()
  assert.equal(store.isKeptThroughWalletLogout(), false, '沒有登入時不標記')
  store.set(a)
  store.keepThroughWalletLogout()
  assert.equal(store.isKeptThroughWalletLogout(), true)
  store.releaseKeep()
  assert.equal(store.isKeptThroughWalletLogout(), false)
  store.keepThroughWalletLogout()
  store.set(b)
  assert.equal(store.isKeptThroughWalletLogout(), false, '重新登入的新權杖不沿用標記')
  store.keepThroughWalletLogout()
  store.clear()
  assert.equal(store.isKeptThroughWalletLogout(), false)
  store.set(a)
  assert.equal(store.isKeptThroughWalletLogout(), false)
})

test('AgentSessionStore：保留標記改變會通知訂閱者（流程停下取消標記時，useAgentService 要立刻重新判斷並結束登入）；沒有改變不通知', () => {
  const store = new AgentSessionStore()
  store.set({ token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 })
  let n = 0
  const unsubscribe = store.subscribe(() => n++)
  store.keepThroughWalletLogout()
  assert.equal(n, 1)
  store.keepThroughWalletLogout()
  assert.equal(n, 1, '已標記：不重複通知')
  store.releaseKeep()
  assert.equal(n, 2)
  store.releaseKeep()
  assert.equal(n, 2, '沒有標記：不通知')
  unsubscribe()
})

test('endAgentSession：沒有 releasePush 時只清 store 與撤銷權杖', async () => {
  const store = new AgentSessionStore()
  const s = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  store.set(s)
  let revoked = 0
  await endAgentSession({ session: s, store, releasePush: undefined, revoke: async () => void revoked++ })
  assert.equal(store.get(), null)
  assert.equal(revoked, 1)
})

test('endAgentSession：store 裡已經不是這個權杖（別的元件剛處理過）就不重複送請求；不會清掉重新登入的新權杖', async () => {
  const store = new AgentSessionStore()
  const a = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  const b = { token: 'tok-B', address: '0x' + '22'.repeat(20), expiresAtMs: 10_000_000 }
  let calls = 0
  const deps = { store, releasePush: async () => void calls++, revoke: async () => void calls++ }
  store.set(a)
  await endAgentSession({ session: a, ...deps })
  await endAgentSession({ session: a, ...deps })
  assert.equal(calls, 2, '第二次沒有再送')
  store.set(b)
  await endAgentSession({ session: a, ...deps })
  assert.equal(store.get(), b)
  assert.equal(calls, 2)
  await endAgentSession({ session: null, ...deps })
  assert.equal(calls, 2)
})

test('revokeSession：用指定的登入狀態（不看 store）撤銷伺服器端的權杖，並只清掉相同的權杖', async () => {
  const store = new AgentSessionStore()
  const requests = []
  const client = createAgentServiceClient({
    baseUrl: 'https://agent.example.com',
    store,
    now: () => 1_000,
    fetchImpl: async (url, init) => {
      requests.push({ url, auth: init.headers.Authorization, method: init.method })
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) }
    },
  })
  const a = { token: 'tok-A', address: account.address, expiresAtMs: 10_000_000 }
  const b = { token: 'tok-B', address: account.address, expiresAtMs: 10_000_000 }
  store.set(b) // 已經重新登入成 B；A 的撤銷不能影響 B
  await client.revokeSession(a)
  assert.deepEqual(requests, [{ url: 'https://agent.example.com/console/logout', auth: 'Bearer tok-A', method: 'POST' }])
  assert.equal(store.get(), b)
})

test('載入狀態：換了 key（授權請求編號、帳戶）後，舊 key 的資料不能再被當成目前的資料；同一個 key 的重新載入保留舊資料', () => {
  const ready = { key: 'oauth:req-1:0xA', state: { status: 'ready', data: { requestId: 'req-1' }, error: null } }
  assert.equal(resolveLoadState(ready, 'oauth:req-1:0xA', true), ready.state)
  // 舊行為：useAgentLoad 保留 prev.data，授權頁會對新的請求編號顯示（並送出）上一個請求的內容
  assert.deepEqual(resolveLoadState(ready, 'oauth:req-2:0xA', true), { status: 'loading', data: null, error: null })
  assert.deepEqual(resolveLoadState(ready, 'oauth:req-2:0xA', false), { status: 'idle', data: null, error: null })
  assert.deepEqual(startLoadState(ready, 'oauth:req-1:0xA').state, { status: 'loading', data: { requestId: 'req-1' }, error: null })
  assert.deepEqual(startLoadState(ready, 'oauth:req-2:0xA'), { key: 'oauth:req-2:0xA', state: { status: 'loading', data: null, error: null } })
})

test('AgentSessionStore：訂閱、清除；晚到的清除不會清掉新的權杖', () => {
  const store = new AgentSessionStore()
  let n = 0
  const off = store.subscribe(() => n++)
  store.set({ token: 'a', address: account.address, expiresAtMs: 1 })
  assert.equal(n, 1)
  store.set({ token: 'b', address: account.address, expiresAtMs: 1 })
  store.clear('a')
  assert.equal(store.get()?.token, 'b')
  assert.equal(n, 2)
  store.clear()
  assert.equal(store.get(), null)
  assert.equal(n, 3)
  store.clear()
  assert.equal(n, 3, '沒有東西可清時不通知')
  off()
  store.set({ token: 'c', address: account.address, expiresAtMs: 1 })
  assert.equal(n, 3)
})

// ── 以假的 fetch 測客戶端 ───────────────────────────────────────────────────

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const r = await handler(String(url), init)
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } })
  }
  return { impl, calls }
}

const sign = (message) => account.signMessage({ message })

test('客戶端：需要登入的請求帶 Bearer、不帶 cookie；沒有權杖時不送出請求', async () => {
  const store = new AgentSessionStore()
  const f = fakeFetch(() => ({ body: { clients: [] } }))
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com/', store, fetchImpl: f.impl, now: () => 1_000 })
  await assert.rejects(client.listClients(), (e) => e.kind === 'unauthorized')
  assert.equal(f.calls.length, 0)
  store.set({ token: 'x402c_tok', address: account.address, expiresAtMs: 10_000_000 })
  assert.deepEqual(await client.listClients(), [])
  assert.equal(f.calls[0].url, 'https://agent.example.com/console/clients')
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer x402c_tok')
  assert.equal(f.calls[0].init.credentials, 'omit')
})

test('客戶端：401 清掉登入狀態；其他錯誤保留；權杖已過期時直接視為未登入', async () => {
  const store = new AgentSessionStore()
  let status = 401
  const f = fakeFetch(() => ({ status, body: { error: status === 401 ? 'unauthorized' : 'server_error' } }))
  let clock = 1_000
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: f.impl, now: () => clock })
  store.set({ token: 'x402c_tok', address: account.address, expiresAtMs: 10_000_000 })
  await assert.rejects(client.listClients(), (e) => e.kind === 'unauthorized')
  assert.equal(store.get(), null)

  store.set({ token: 'x402c_tok2', address: account.address, expiresAtMs: 10_000_000 })
  status = 500
  await assert.rejects(client.listClients(), (e) => e.kind === 'http' && e.status === 500)
  assert.ok(store.get(), '5xx 不清掉登入')

  clock = 9_999_000
  await assert.rejects(client.listClients(), (e) => e.kind === 'unauthorized')
  assert.equal(store.get(), null, '已過期的權杖不再使用')
})

test('客戶端：網路錯誤、逾時、429、回應格式不對', async () => {
  const store = new AgentSessionStore()
  store.set({ token: 'x402c_tok', address: account.address, expiresAtMs: 10_000_000 })
  const mk = (impl, extra = {}) => createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: impl, now: () => 1_000, ...extra })
  await assert.rejects(mk(async () => { throw new TypeError('fetch failed') }).listClients(), (e) => e.kind === 'network')
  await assert.rejects(
    mk((_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))), { timeoutMs: 20 }).listClients(),
    (e) => e.kind === 'timeout'
  )
  const limited = fakeFetch(() => ({ status: 429, body: { error: 'too_many_requests' }, headers: { 'retry-after': '12' } }))
  await assert.rejects(mk(limited.impl).listClients(), (e) => e.kind === 'http' && e.status === 429 && e.retryAfterSeconds === 12)
  const bad = fakeFetch(() => ({ body: { nope: true } }))
  await assert.rejects(mk(bad.impl).listClients(), (e) => e.kind === 'invalid_response')
})

test('客戶端 signIn：核對 nonce、簽名後送出 verify，權杖只進記憶體 store', async () => {
  const store = new AgentSessionStore()
  let verifyBody = null
  const f = fakeFetch((url, init) => {
    if (url.endsWith('/console/siwe/nonce')) return { body: { ...INFO, version: '1', expiresAt: '2026-12-02T12:10:00.000Z' } }
    if (url.endsWith('/console/siwe/verify')) {
      verifyBody = JSON.parse(init.body)
      return { body: { token: 'x402c_new', tokenType: 'Bearer', expiresAt: '2026-12-02T14:00:00.000Z', address: account.address } }
    }
    return { status: 404, body: { error: 'not_found' } }
  })
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: f.impl, now: () => NOW.getTime() })
  const session = await client.signIn({ address: account.address.toLowerCase(), expected: EXPECTED, signMessage: sign })
  assert.equal(session.address, account.address)
  assert.equal(session.token, 'x402c_new')
  assert.equal(store.get(), session)
  assert.equal(session.expiresAtMs, Date.parse('2026-12-02T14:00:00.000Z'))
  assert.ok(verifyBody.message.includes(`\n${account.address}\n`))
  assert.match(verifyBody.signature, /^0x[0-9a-f]{130}$/)
  // nonce 與 verify 都不帶 Authorization
  assert.ok(f.calls.every((c) => !c.init.headers.Authorization))
})

test('客戶端 signIn：domain 不符就不叫錢包簽名；簽名不是 65 位元組、回傳的位址不同都會失敗', async () => {
  const store = new AgentSessionStore()
  let signed = 0
  const countingSign = async (m) => {
    signed++
    return sign(m)
  }
  const evil = fakeFetch(() => ({ body: { ...INFO, domain: 'evil.example.com', version: '1' } }))
  const c1 = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: evil.impl, now: () => NOW.getTime() })
  await assert.rejects(c1.signIn({ address: account.address, expected: EXPECTED, signMessage: countingSign }), (e) => e.kind === 'siwe_mismatch')
  assert.equal(signed, 0)

  const good = (verify) => fakeFetch((url) => (url.endsWith('/nonce') ? { body: { ...INFO, version: '1' } } : verify()))
  const c2 = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: good(() => ({ body: {} })).impl, now: () => NOW.getTime() })
  await assert.rejects(c2.signIn({ address: account.address, expected: EXPECTED, signMessage: async () => '0x' + '11'.repeat(100) }), (e) => e.code === 'invalid_signature')
  const other = '0x' + '22'.repeat(20)
  const c3 = createAgentServiceClient({
    baseUrl: 'https://agent.example.com',
    store,
    fetchImpl: good(() => ({ body: { token: 'x402c_t', tokenType: 'Bearer', expiresAt: '2026-12-02T14:00:00.000Z', address: other } })).impl,
    now: () => NOW.getTime(),
  })
  await assert.rejects(c3.signIn({ address: account.address, expected: EXPECTED, signMessage: sign }), (e) => e.kind === 'invalid_response')
  assert.equal(store.get(), null)
})

test('客戶端 consent：回傳的轉址不在允許範圍時不給網址', async () => {
  const store = new AgentSessionStore()
  store.set({ token: 'x402c_tok', address: account.address, expiresAtMs: 10_000_000 })
  const request = parseOAuthRequest({
    requestId: 'req_1',
    client: { id: 'c1', name: 'Claude', redirectHost: 'claude.ai', createdAt: '2026-12-02T12:00:00.000Z' },
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    resource: 'https://agent.example.com/mcp',
    expiresAt: '2026-12-02T12:10:00.000Z',
  })
  const respond = (redirect_url) => fakeFetch(() => ({ body: { redirect_url, approved: true } }))
  const mk = (f) => createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: f.impl, now: () => 1_000 })
  const ok = respond('https://claude.ai/api/mcp/auth_callback?code=abc&state=s')
  const out = await mk(ok).consent(request, true)
  assert.equal(out.redirectUrl, 'https://claude.ai/api/mcp/auth_callback?code=abc&state=s')
  assert.deepEqual(JSON.parse(ok.calls[0].init.body), { request_id: 'req_1', approve: true })
  await assert.rejects(mk(respond('https://evil.example.com/steal?code=abc')).consent(request, true), (e) => e.kind === 'redirect_blocked')
  await assert.rejects(mk(respond(undefined)).consent(request, true), (e) => e.kind === 'redirect_blocked')
})

test('錯誤說明：每個錯誤碼在繁中與英文介面都有說明（英文不含中文）', () => {
  const errors = [
    ...['disabled', 'network', 'timeout', 'unauthorized', 'invalid_response', 'siwe_mismatch', 'redirect_blocked'].map((kind) => new AgentServiceError(kind)),
    ...['unauthorized', 'not_found', 'invalid_nonce', 'domain_mismatch', 'uri_mismatch', 'chain_mismatch', 'not_yet_valid', 'message_too_old', 'expired', 'invalid_signature', 'signer_mismatch', 'invalid_message', 'invalid_version', 'misdirected_request', 'invalid_request', 'allowlist_full', 'too_many_requests'].map(
      (code) => new AgentServiceError('http', { status: 400, code })
    ),
    new AgentServiceError('http', { status: 429, retryAfterSeconds: 9 }),
    new AgentServiceError('http', { status: 503 }),
    new Error('plain'),
  ]
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    for (const e of errors) {
      const text = describeAgentServiceError(e)
      assert.ok(text.length > 0)
      if (lang === 'en') assert.ok(!CJK.test(text), `${e.kind}/${e.code}: ${text}`)
    }
  }
  setCurrentLang('en')
  assert.equal(describeAgentServiceError(new AgentServiceError('http', { status: 429, retryAfterSeconds: 9 })), 'Too many requests; try again in 9 s.')
  setCurrentLang('zh-TW')
})

// ── 設定 ────────────────────────────────────────────────────────────────────

test('NEXT_PUBLIC_AGENT_SERVICE_URL：未設定是未啟用（沒有警告）；格式不合是警告且未啟用', () => {
  assert.deepEqual(parseAgentServiceUrl(undefined), { url: null, issues: [] })
  assert.deepEqual(parseAgentServiceUrl('   '), { url: null, issues: [] })
  assert.equal(parseAgentServiceUrl('https://agent.foodpenguin.space').url, 'https://agent.foodpenguin.space')
  assert.equal(parseAgentServiceUrl(' https://agent.foodpenguin.space/ ').url, 'https://agent.foodpenguin.space')
  assert.equal(parseAgentServiceUrl('http://localhost:4040').url, 'http://localhost:4040')
  assert.equal(parseAgentServiceUrl('http://127.0.0.1:4040').url, 'http://127.0.0.1:4040')
  for (const bad of ['agent.example.com', 'http://agent.example.com', 'ftp://agent.example.com', 'https://agent.example.com/mcp', 'https://agent.example.com/?x=1', 'https://agent.example.com/#a', 'https://user:pw@agent.example.com']) {
    const r = parseAgentServiceUrl(bad)
    assert.equal(r.url, null, bad)
    assert.equal(r.issues.length, 1, bad)
    assert.equal(r.issues[0].level, 'warning')
    assert.equal(r.issues[0].key, 'NEXT_PUBLIC_AGENT_SERVICE_URL')
  }
  // 整體設定：沒設定時不增加 issue；設定錯誤只是警告，不阻擋其他功能
  const base = { apiBaseUrl: 'http://localhost:3001/v1', privyAppId: 'x' }
  const none = parseAppConfig(base, { isProduction: true })
  assert.equal(none.agentServiceUrl, null)
  assert.deepEqual(none.issues, [])
  const good = parseAppConfig({ ...base, agentServiceUrl: 'https://agent.example.com' }, { isProduction: true })
  assert.equal(good.agentServiceUrl, 'https://agent.example.com')
  const bad = parseAppConfig({ ...base, agentServiceUrl: 'agent.example.com' }, { isProduction: true })
  assert.equal(bad.agentServiceUrl, null)
  assert.ok(bad.issues.every((i) => i.level === 'warning'))
})

test('連接器網址：origin 加 /mcp', () => {
  assert.equal(mcpConnectorUrl('https://agent.foodpenguin.space'), 'https://agent.foodpenguin.space/mcp')
  assert.equal(mcpConnectorUrl('https://agent.foodpenguin.space/'), 'https://agent.foodpenguin.space/mcp')
})

// ── 與真的代理服務端對端（記憶體 repository，不連資料庫）─────────────────────

test('端對端：前端客戶端對真的代理服務完成 SIWE 登入、授權同意、客戶端清單、撤銷、登出', { skip: skipLive }, async () => {
  const h = service.helpers
  const app = await h.startApp()
  try {
    const store = new AgentSessionStore()
    const client = createAgentServiceClient({ baseUrl: app.base, store, now: app.clock.ms })
    const expected = { host: 'console.example.com', origin: 'https://console.example.com', chainId: 84532 }

    // 登入：訊息由前端自己組，代理服務在伺服器端驗證
    const session = await client.signIn({ address: account.address, expected, signMessage: sign })
    assert.equal(session.address, account.address)
    assert.match(session.token, /^x402c_/)
    const me = await h.getJson(`${app.base}/console/me`, { headers: h.authHeader(session.token) })
    assert.equal(me.status, 200)
    assert.equal(me.body.address, account.address)

    // 與代理服務不同的主控台網址：前端在簽名前就拒絕
    await assert.rejects(
      client.signIn({ address: account.address, expected: { ...expected, origin: 'https://other.example.com', host: 'other.example.com' }, signMessage: sign }),
      (e) => e.kind === 'siwe_mismatch'
    )

    // Claude 的授權請求：註冊 → authorize → 前端讀取請求並同意
    const reg = await h.registerClient(app, { clientName: 'Claude' })
    const { challenge, verifier } = h.pkcePair()
    const auth = await h.authorize(app, { clientId: reg.body.client_id, challenge })
    const requestId = new URL(auth.location).searchParams.get('request')
    const request = await client.getOAuthRequest(requestId)
    assert.equal(request.client.redirectHost, 'claude.ai')
    assert.equal(request.redirectUri, h.CLAUDE_REDIRECT)
    assert.equal(request.client.name, 'Claude')
    const out = await client.consent(request, true)
    assert.equal(out.approved, true)
    assert.ok(isAllowedRedirect(out.redirectUrl))
    const code = new URL(out.redirectUrl).searchParams.get('code')
    assert.ok(code)
    const tok = await h.exchangeCode(app, { clientId: reg.body.client_id, code, verifier })
    assert.equal(tok.status, 200)

    // 同一個請求只能用一次
    await assert.rejects(client.consent(request, true), (e) => e.kind === 'http')

    // 客戶端清單與撤銷
    const list = await client.listClients()
    assert.equal(list.length, 1)
    assert.equal(list[0].redirectHost, 'claude.ai')
    assert.equal(list[0].status, 'active')
    await client.revokeClient(list[0].id)
    assert.equal((await client.listClients())[0].status, 'revoked')
    await assert.rejects(client.revokeClient('nonexistent-client'), (e) => e.kind === 'http' && e.status === 404)

    // 拒絕：回傳 error 轉址
    const reg2 = await h.registerClient(app, { clientName: 'Other' })
    const auth2 = await h.authorize(app, { clientId: reg2.body.client_id, challenge: h.pkcePair().challenge })
    const request2 = await client.getOAuthRequest(new URL(auth2.location).searchParams.get('request'))
    const denied = await client.consent(request2, false)
    assert.equal(denied.approved, false)
    assert.equal(new URL(denied.redirectUrl).searchParams.get('error'), 'access_denied')

    // 登出：權杖失效，之後的請求回 401
    const token = session.token
    await client.logout()
    assert.equal(store.get(), null)
    const after = await h.getJson(`${app.base}/console/me`, { headers: h.authHeader(token) })
    assert.equal(after.status, 401)
  } finally {
    await app.close()
  }
})
