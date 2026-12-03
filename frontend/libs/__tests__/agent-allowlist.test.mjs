import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress } from 'viem'
import {
  ALLOWLIST_LABEL_MAX,
  allowlistName,
  cleanAllowlistLabel,
  matchAllowlist,
  parseAllowlistEntries,
  parseAllowlistEntry,
  parseAllowlistInput,
  shortenAllowlistValue,
} from '../agent-allowlist.ts'
import { AgentServiceError, AgentSessionStore, createAgentServiceClient } from '../agent-service.ts'

const ADDR = getAddress('0x00000000000000000000000000000000000000a1')
const OTHER = getAddress('0x00000000000000000000000000000000000000b2')
const entry = (over = {}) => ({ id: 'e1', kind: 'url', value: 'api.example.com', label: '', createdAt: '2026-12-03T00:00:00.000Z', ...over })

// ── parseAllowlistInput ─────────────────────────────────────────────────────

test('parseAllowlistInput：0x 加 40 個十六進位字元是地址，存成 EIP-55', () => {
  assert.deepEqual(parseAllowlistInput(ADDR.toLowerCase()), { kind: 'address', value: ADDR })
  assert.deepEqual(parseAllowlistInput(`  ${ADDR}  `), { kind: 'address', value: ADDR })
  assert.deepEqual(parseAllowlistInput(`0x${ADDR.slice(2).toUpperCase()}`), { kind: 'address', value: ADDR })
})

test('parseAllowlistInput：大小寫混用但校驗碼不對、長度不對的 0x 開頭字串都是壞地址（不會被當成網址）', () => {
  // 取一個含字母的真實位址，翻轉第一個字母的大小寫，校驗碼就不對了
  const real = getAddress('0x52908400098527886E0F7030069857D2E4169EE7')
  const flipped = real.replace(/[a-fA-F]/, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
  assert.notEqual(flipped, real)
  assert.deepEqual(parseAllowlistInput(real), { kind: 'address', value: real })
  assert.deepEqual(parseAllowlistInput(flipped), { error: 'bad_address' })
  assert.deepEqual(parseAllowlistInput('0x1234'), { error: 'bad_address' })
  assert.deepEqual(parseAllowlistInput(`${ADDR}00`), { error: 'bad_address' })
  assert.deepEqual(parseAllowlistInput('0x'), { error: 'bad_address' })
})

test('parseAllowlistInput：網址只留主機（小寫、非預設埠才帶埠），沒有協定時當成 https', () => {
  assert.deepEqual(parseAllowlistInput('API.Example.com'), { kind: 'url', value: 'api.example.com' })
  assert.deepEqual(parseAllowlistInput('https://api.example.com/v1/chat?x=1#y'), { kind: 'url', value: 'api.example.com' })
  assert.deepEqual(parseAllowlistInput('http://api.example.com'), { kind: 'url', value: 'api.example.com' })
  assert.deepEqual(parseAllowlistInput('https://api.example.com:443/x'), { kind: 'url', value: 'api.example.com' })
  assert.deepEqual(parseAllowlistInput('http://api.example.com:80'), { kind: 'url', value: 'api.example.com' })
  assert.deepEqual(parseAllowlistInput('api.example.com:8443/pay'), { kind: 'url', value: 'api.example.com:8443' })
  assert.deepEqual(parseAllowlistInput('localhost:3000'), { kind: 'url', value: 'localhost:3000' })
  assert.deepEqual(parseAllowlistInput('https://bücher.example/'), { kind: 'url', value: 'xn--bcher-kva.example' })
})

test('parseAllowlistInput：空白、帶帳密、非 http(s)、含空白、無法解析都拒絕', () => {
  assert.deepEqual(parseAllowlistInput(''), { error: 'empty' })
  assert.deepEqual(parseAllowlistInput('   '), { error: 'empty' })
  for (const bad of ['https://user:pw@api.example.com', 'https://user@api.example.com', 'ftp://api.example.com', 'javascript:alert(1)', 'mailto:a@b.co', 'api example.com', 'https://', 'https://exa mple.com', 'http://[::1', 'a b']) {
    assert.deepEqual(parseAllowlistInput(bad), { error: 'bad_url' }, bad)
  }
})

// ── 暱稱與項目 ──────────────────────────────────────────────────────────────

test('cleanAllowlistLabel：去控制字元與頭尾空白，最多 32 字元；非字串是空字串', () => {
  assert.equal(cleanAllowlistLabel('  My\u0000 API\n '), 'My API')
  assert.equal(cleanAllowlistLabel('x'.repeat(100)).length, ALLOWLIST_LABEL_MAX)
  assert.equal(cleanAllowlistLabel(null), '')
  assert.equal(cleanAllowlistLabel(5), '')
})

test('parseAllowlistEntries：壞項目逐筆丟掉，好的保留；值以本機規則再正規化；整體格式不對回傳空陣列', () => {
  const at = '2026-12-03T00:00:00.000Z'
  const good = [
    { id: 'a1', kind: 'address', value: ADDR.toLowerCase(), label: 'Alice', createdAt: at },
    { id: 'b2', kind: 'url', value: 'API.Example.com', label: null, createdAt: at },
  ]
  const bad = [
    null,
    'x',
    { id: '', kind: 'url', value: 'a.example', label: '', createdAt: at },
    { id: 'c3', kind: 'nope', value: 'a.example', label: '', createdAt: at },
    { id: 'c4', kind: 'address', value: 'api.example.com', label: '', createdAt: at },
    { id: 'c5', kind: 'url', value: ADDR, label: '', createdAt: at },
    { id: 'c6', kind: 'url', value: 'https://u:p@evil.example', label: '', createdAt: at },
    { id: 'c7', kind: 'url', value: 'a.example', label: '', createdAt: 'not a date' },
    { id: 'bad id', kind: 'url', value: 'a.example', label: '', createdAt: at },
    { id: 'c9', kind: 'url', value: 42, label: '', createdAt: at },
  ]
  const out = parseAllowlistEntries({ entries: [...bad, ...good] })
  assert.deepEqual(
    out.map((e) => [e.id, e.kind, e.value, e.label]),
    [
      ['a1', 'address', ADDR, 'Alice'],
      ['b2', 'url', 'api.example.com', ''],
    ]
  )
  assert.deepEqual(parseAllowlistEntries(null), [])
  assert.deepEqual(parseAllowlistEntries({ entries: 'x' }), [])
  assert.deepEqual(parseAllowlistEntries({}), [])
  assert.equal(parseAllowlistEntry({ id: 'a1', kind: 'address', value: ADDR, label: 'x'.repeat(99), createdAt: at }).label.length, ALLOWLIST_LABEL_MAX)
})

test('顯示：有暱稱用暱稱；地址縮短、長主機保留頭尾', () => {
  assert.equal(allowlistName({ label: 'Alice', value: ADDR }), 'Alice')
  assert.equal(allowlistName({ label: '', value: ADDR }), ADDR)
  assert.equal(shortenAllowlistValue({ kind: 'address', value: ADDR }), `${ADDR.slice(0, 6)}…${ADDR.slice(-4)}`)
  assert.equal(shortenAllowlistValue({ kind: 'url', value: 'api.example.com' }), 'api.example.com')
  const long = `${'a'.repeat(50)}.example.com`
  const short = shortenAllowlistValue({ kind: 'url', value: long })
  assert.ok(short.length < long.length && short.includes('…') && short.endsWith('.example.com'))
})

// ── matchAllowlist ──────────────────────────────────────────────────────────

test('matchAllowlist：地址不分大小寫；網址以主機（含埠）完全相等；回傳第一筆符合的', () => {
  const entries = [entry({ id: 'u', value: 'api.example.com', label: 'U' }), entry({ id: 'a', kind: 'address', value: ADDR, label: 'A' })]
  assert.equal(matchAllowlist(entries, { address: ADDR.toLowerCase() })?.id, 'a')
  assert.equal(matchAllowlist(entries, { address: ADDR })?.id, 'a')
  assert.equal(matchAllowlist(entries, { address: OTHER }), null)
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://API.example.com/v1/x' })?.id, 'u')
  assert.equal(matchAllowlist(entries, { endpointUrl: 'http://api.example.com:80/x' })?.id, 'u')
  // 兩者都符合：依清單順序
  assert.equal(matchAllowlist(entries, { address: ADDR, endpointUrl: 'https://api.example.com/' })?.id, 'u')
  assert.equal(matchAllowlist([...entries].reverse(), { address: ADDR, endpointUrl: 'https://api.example.com/' })?.id, 'a')
})

test('matchAllowlist：埠不同、子網域、前後綴、雷同的主機都不符合', () => {
  const entries = [entry({ value: 'api.example.com' })]
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://api.example.com:8443/' }), null)
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://sub.api.example.com/' }), null)
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://example.com/' }), null)
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://api.example.com.evil.example/' }), null)
  assert.equal(matchAllowlist(entries, { endpointUrl: 'https://evil.example/api.example.com' }), null)
  assert.equal(matchAllowlist([entry({ value: 'api.example.com:8443' })], { endpointUrl: 'https://api.example.com/' }), null)
  assert.equal(matchAllowlist([entry({ value: 'api.example.com:8443' })], { endpointUrl: 'https://api.example.com:8443/x' })?.value, 'api.example.com:8443')
})

test('matchAllowlist：空清單、缺值、壞網址、壞地址都不符合；被截斷的長主機絕不符合', () => {
  assert.equal(matchAllowlist([], { address: ADDR, endpointUrl: 'https://api.example.com/' }), null)
  assert.equal(matchAllowlist([entry()], {}), null)
  assert.equal(matchAllowlist([entry()], { address: null, endpointUrl: null }), null)
  assert.equal(matchAllowlist([entry()], { endpointUrl: 'not a url' }), null)
  assert.equal(matchAllowlist([entry({ kind: 'address', value: ADDR })], { address: 'nope' }), null)
  // hostnameFromEndpoint 把過長的主機截成「前 80 字元…」：就算清單裡正好存了那個前綴加「…」，也不能符合
  const longHost = `${'a'.repeat(90)}.example.com`
  const truncated = `${longHost.slice(0, 80)}…`
  assert.equal(matchAllowlist([entry({ value: longHost })], { endpointUrl: `https://${longHost}/` }), null)
  assert.equal(matchAllowlist([entry({ value: truncated })], { endpointUrl: `https://${longHost}/` }), null)
})

// ── 代理服務客戶端 ──────────────────────────────────────────────────────────

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const r = await handler(String(url), init)
    return new Response(JSON.stringify(r.body ?? null), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } })
  }
  return { impl, calls }
}

function mkClient(handler) {
  const store = new AgentSessionStore()
  store.set({ token: 'x402c_tok', address: ADDR, expiresAtMs: 10_000_000 })
  const f = fakeFetch(handler)
  return { f, client: createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: f.impl, now: () => 1_000 }) }
}

test('客戶端：listAllowlist 帶 Bearer，丟掉壞項目；整體格式不對拋 invalid_response', async () => {
  const good = { id: 'a1', kind: 'address', value: ADDR, label: 'A', createdAt: '2026-12-03T00:00:00.000Z' }
  const { f, client } = mkClient(() => ({ body: { entries: [good, { id: 1 }] } }))
  const out = await client.listAllowlist()
  assert.deepEqual(out, [good])
  assert.equal(f.calls[0].url, 'https://agent.example.com/console/allowlist')
  assert.equal(f.calls[0].init.method, 'GET')
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer x402c_tok')
  assert.equal(f.calls[0].init.credentials, 'omit')
  const bad = mkClient(() => ({ body: { nope: [] } }))
  await assert.rejects(bad.client.listAllowlist(), (e) => e instanceof AgentServiceError && e.kind === 'invalid_response')
})

test('客戶端：addAllowlistEntry 送 kind、value、label（沒有暱稱就不帶）；201 與 200 都回傳 created', async () => {
  const e1 = { id: 'a1', kind: 'url', value: 'api.example.com', label: 'Mine', createdAt: '2026-12-03T00:00:00.000Z' }
  const a = mkClient(() => ({ status: 201, body: { entry: e1, created: true } }))
  assert.deepEqual(await a.client.addAllowlistEntry({ kind: 'url', value: 'api.example.com', label: 'Mine' }), { entry: e1, created: true })
  assert.equal(a.f.calls[0].init.method, 'POST')
  assert.equal(a.f.calls[0].url, 'https://agent.example.com/console/allowlist')
  assert.deepEqual(JSON.parse(a.f.calls[0].init.body), { kind: 'url', value: 'api.example.com', label: 'Mine' })
  const b = mkClient(() => ({ status: 200, body: { entry: e1, created: false } }))
  assert.equal((await b.client.addAllowlistEntry({ kind: 'url', value: 'api.example.com' })).created, false)
  assert.deepEqual(JSON.parse(b.f.calls[0].init.body), { kind: 'url', value: 'api.example.com' })
  const full = mkClient(() => ({ status: 409, body: { error: 'allowlist_full' } }))
  await assert.rejects(full.client.addAllowlistEntry({ kind: 'url', value: 'x.example' }), (e) => e.code === 'allowlist_full' && e.status === 409)
  const garbled = mkClient(() => ({ body: { entry: { id: 1 }, created: true } }))
  await assert.rejects(garbled.client.addAllowlistEntry({ kind: 'url', value: 'x.example' }), (e) => e.kind === 'invalid_response')
})

test('客戶端：removeAllowlistEntry 走 POST /delete；編號格式不對不送出；404 拋 not_found', async () => {
  const ok = mkClient(() => ({ body: { ok: true, removed: true } }))
  await ok.client.removeAllowlistEntry('a1')
  assert.equal(ok.f.calls[0].url, 'https://agent.example.com/console/allowlist/a1/delete')
  assert.equal(ok.f.calls[0].init.method, 'POST')
  await assert.rejects(ok.client.removeAllowlistEntry('../x'), (e) => e.code === 'not_found')
  assert.equal(ok.f.calls.length, 1)
  const gone = mkClient(() => ({ status: 404, body: { error: 'not_found' } }))
  await assert.rejects(gone.client.removeAllowlistEntry('a1'), (e) => e.code === 'not_found')
})
