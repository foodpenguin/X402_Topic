import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseClients, parseCredentials, parsePreparedMandate, parseServiceMandates, AgentServiceError, describeAgentServiceError, createAgentServiceClient, AgentSessionStore } from '../agent-service.ts'
import { ApiError, buildHttpError, describeApiError } from '../api/errors.ts'
import { isMandateNotFound, isPolicyNotFound, parseMandate, parseMandateDetail, parseMandateList, parseMandateRelay, parsePolicy } from '../api/mandates.ts'
import { mandateBlockMessage, mandateBlockReason } from '../mandate-wallet.ts'
import { deriveStatus, mergeMandates, policyIsEmpty, ZERO_REPORT_WARN_PERCENT } from '../mandate-view.ts'
import { setCurrentLang } from '../i18n.ts'

// ── 資料 ────────────────────────────────────────────────────────────────────

const NOW = 1_800_000_000
const H1 = `0x${'11'.repeat(32)}`
const H2 = `0x${'22'.repeat(32)}`
const OWNER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
const DELEGATE = '0x00000000000000000000000000000000000000E5'

const fields = (over = {}) => ({ owner: OWNER, delegate: DELEGATE, maxPerLock: '1000000', totalCap: '5000000', validAfter: NOW - 10, expiresAt: NOW + 7 * 86400, registerBy: NOW + 3000, salt: `0x${'ab'.repeat(32)}`, ...over })
const svc = (over = {}) => ({ mandateHash: H1, delegateAddress: DELEGATE, mandate: fields(over.fields), status: 'ACTIVE', retiredReason: null, todayCalls: 3, createdAtMs: 1, activatedAtMs: 2, retiredAtMs: null, ...over })
const gw = (over = {}) => ({
  mandateHash: H1, chainId: 84532, owner: OWNER, delegate: DELEGATE, maxPerLock: '1000000', totalCap: '5000000', validAfter: NOW - 10, expiresAt: NOW + 7 * 86400, registerBy: NOW + 3000, salt: `0x${'ab'.repeat(32)}`,
  registered: true, registerTxHash: `0x${'33'.repeat(32)}`, revokedAt: null, used: '1000000', open: '2000000', openZeroReport: '500000', remaining: '2000000', pausedReason: null,
  policy: { version: 1, policyHash: `0x${'44'.repeat(32)}`, issuedAt: NOW }, ...over,
})
const status = (s, g, empty = false, now = NOW) => deriveStatus({ service: s, gateway: g, policyEmpty: empty, nowSec: now })

// ── 狀態 ────────────────────────────────────────────────────────────────────

test('狀態：尚未登記是草稿（要登記），過了登記截止時間是已過期', () => {
  const s = svc({ status: 'PREPARED' })
  assert.deepEqual(status(s, gw({ registered: false, policy: null })), { status: 'draft', pause: null, nextStep: 'register' })
  assert.equal(status(s, gw({ registered: false, policy: null }), false, NOW + 4000).status, 'expired')
  assert.equal(status(svc({ status: 'RETIRED', retiredReason: 'not_registered' }), gw({ registered: false })).status, 'expired')
})

test('狀態：已登記但沒有政策是草稿（要設定政策）；有政策且允許清單不是空的才是使用中', () => {
  assert.deepEqual(status(svc(), gw({ policy: null })), { status: 'draft', pause: null, nextStep: 'policy' })
  assert.deepEqual(status(svc(), gw()), { status: 'active', pause: null, nextStep: null })
})

test('狀態：緊急停用（允許清單空）與對帳暫停都是 paused，原因不同', () => {
  assert.deepEqual(status(svc(), gw(), true), { status: 'paused', pause: 'stopped', nextStep: null })
  assert.deepEqual(status(svc(), gw({ pausedReason: 'MANDATE_LEDGER_BEHIND' })), { status: 'paused', pause: 'reconcile', nextStep: null })
})

test('狀態：已撤銷（鏈上、或擁有者丟棄草稿）優先於其他；到期是已過期', () => {
  assert.equal(status(svc(), gw({ revokedAt: NOW - 5 })).status, 'revoked')
  assert.equal(status(svc({ status: 'RETIRED', retiredReason: 'revoked' }), null).status, 'revoked')
  assert.equal(status(svc({ status: 'RETIRED', retiredReason: 'owner_retired' }), gw({ registered: false })).status, 'revoked')
  assert.equal(status(svc(), gw(), false, NOW + 8 * 86400).status, 'expired')
  assert.equal(status(svc({ status: 'RETIRED', retiredReason: 'expired' }), gw(), false).status, 'expired')
})

test('狀態：Gateway 資料不可用（null）時以代理服務的狀態推測', () => {
  assert.equal(status(svc({ status: 'ACTIVE' }), null).status, 'active')
  assert.equal(status(svc({ status: 'PREPARED' }), null).status, 'draft')
})

// ── 合併 ────────────────────────────────────────────────────────────────────

test('合併：額度原樣顯示，剩餘可以是負的；回報 0 的占用比例以 totalCap 為分母', () => {
  const rows = mergeMandates({ service: [svc()], gateway: [gw({ remaining: '-250000', openZeroReport: '2500000' })], nowSec: NOW })
  assert.equal(rows.length, 1)
  const r = rows[0]
  assert.equal(r.remaining, '-250000', '不截成 0')
  assert.equal(r.used, '1000000')
  assert.equal(r.held, '2000000')
  assert.equal(r.zeroReport, '2500000')
  assert.equal(r.zeroReportPercent, 50)
  assert.ok(r.zeroReportPercent >= ZERO_REPORT_WARN_PERCENT)
  assert.equal(r.todayCalls, 3)
  assert.equal(r.status, 'active')
  assert.equal(r.canRevoke, true)
  assert.equal(r.canStop, true)
})

test('合併：Gateway 清單還沒載入（null）→ 額度都是未知（null），不是 0', () => {
  const [r] = mergeMandates({ service: [svc()], gateway: null, nowSec: NOW })
  assert.equal(r.gateway, null)
  assert.equal(r.used, null)
  assert.equal(r.held, null)
  assert.equal(r.remaining, null)
  assert.equal(r.zeroReportPercent, null)
  assert.equal(r.canStop, false)
})

test('合併：Gateway 上找不到的委託（還沒被 Indexer 看到）→ 草稿，額度未知；撤銷與停用的判斷', () => {
  const [draft] = mergeMandates({ service: [svc({ status: 'PREPARED' })], gateway: [], nowSec: NOW })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.used, null)
  assert.equal(draft.canRevoke, true, '尚未登記也可以撤銷')
  assert.equal(draft.canStop, false)
  const [revoked] = mergeMandates({ service: [svc()], gateway: [gw({ revokedAt: NOW - 1 })], nowSec: NOW })
  assert.equal(revoked.canRevoke, false)
  assert.equal(revoked.canStop, false)
})

test('合併：政策的允許清單是空的 → 停用中，不能再「停用」；多份委託依代理服務的順序、以編號對應 Gateway', () => {
  const rows = mergeMandates({
    service: [svc({ mandateHash: H2 }), svc({ mandateHash: H1 })],
    gateway: [gw({ mandateHash: H1, used: '7' }), gw({ mandateHash: H2, used: '9' })],
    policyEmpty: new Map([[H2, true]]),
    nowSec: NOW,
  })
  assert.deepEqual(rows.map((r) => [r.mandateHash, r.status, r.used]), [[H2, 'paused', '9'], [H1, 'active', '7']])
  assert.equal(rows[0].canStop, false)
  assert.equal(policyIsEmpty(null), null)
  assert.equal(policyIsEmpty({ allowedProviders: [] }), true)
  assert.equal(policyIsEmpty({ allowedProviders: ['0x1'] }), false)
})

// ── 解析 ────────────────────────────────────────────────────────────────────

test('Gateway：委託鏡像的解析（含負的剩餘額度、未登記就撤銷的雜湊只有最少欄位）', () => {
  const m = parseMandate({
    mandateHash: H1.toUpperCase().replace('0X', '0x'), chainId: 84532, owner: OWNER, delegate: DELEGATE, maxPerLock: '1', totalCap: '5', validAfter: 1, expiresAt: 2, registerBy: 3, salt: `0x${'ab'.repeat(32)}`,
    registered: true, registerTxHash: `0x${'33'.repeat(32)}`, revokedAt: null, used: '0', open: '0', openZeroReport: '0', remaining: '-3', pausedReason: null, policy: { version: 2, policyHash: H2, issuedAt: 9 },
  })
  assert.equal(m.mandateHash, H1)
  assert.equal(m.remaining, '-3')
  assert.deepEqual(m.policy, { version: 2, policyHash: H2, issuedAt: 9 })
  const minimal = parseMandate({ mandateHash: H1, owner: OWNER, delegate: null, maxPerLock: null, totalCap: null, validAfter: null, expiresAt: null, registerBy: null, salt: null, registered: false, registerTxHash: null, revokedAt: 1790000000, used: '0', open: '0', openZeroReport: '0', remaining: null, pausedReason: null, policy: null })
  assert.equal(minimal.registered, false)
  assert.equal(minimal.revokedAt, 1790000000)
  assert.equal(minimal.remaining, null)
  assert.throws(() => parseMandate({ mandateHash: 'x', owner: OWNER, used: '0', open: '0', openZeroReport: '0' }), ApiError)
  assert.throws(() => parseMandate({ mandateHash: H1, owner: OWNER, used: 'abc', open: '0', openZeroReport: '0' }), ApiError)
  assert.throws(() => parseMandateList({ mandates: 'no' }), ApiError)
  const detail = parseMandateDetail({ ...gw(), ownerSignature: '0xaa', delegateSignature: '0xbb', registerBlock: 12 })
  assert.equal(detail.registerBlock, 12)
  assert.equal(detail.ownerSignature, '0xaa')
})

test('Gateway：代送回應、政策回應與 404 的辨識（40406、40407）', () => {
  const relay = parseMandateRelay({ mandateHash: H1, relayId: '00000000-0000-4000-8000-000000000001', status: 'QUEUED', txHash: null, replay: true })
  assert.equal(relay.relayId, '00000000-0000-4000-8000-000000000001')
  assert.equal(relay.replay, true)
  assert.equal(parseMandateRelay({ mandateHash: H1, relayId: null, status: 'CONFIRMED', alreadyRegistered: true }).alreadyRegistered, true)
  assert.throws(() => parseMandateRelay({ mandateHash: H1, relayId: 'not-a-uuid', status: 'QUEUED' }), ApiError)
  const policy = parsePolicy({ mandateHash: H1, version: 3, issuedAt: 5, policyHash: H2, policy: { a: 1 }, signature: '0xcc' })
  assert.equal(policy.version, 3)
  assert.throws(() => parsePolicy({ mandateHash: H1, version: 0, issuedAt: 5, policyHash: H2, policy: {} }), ApiError)
  const nf = (code) => new ApiError({ kind: 'http', status: 404, code })
  assert.equal(isMandateNotFound(nf(40406)), true)
  assert.equal(isMandateNotFound(nf(40407)), false)
  assert.equal(isPolicyNotFound(nf(40407)), true)
  assert.equal(isMandateNotFound(new ApiError({ kind: 'http', status: 404, code: null })), false, '位址設錯的 404 不是「還沒有紀錄」')
})

test('代理服務：候選委託、清單、客戶端與憑證的解析', () => {
  const f = fields()
  const prepared = parsePreparedMandate({ mandate: f, mandateHash: H1, delegateSignature: `0x${'55'.repeat(65)}` })
  assert.equal(prepared.mandate.totalCap, '5000000')
  assert.throws(() => parsePreparedMandate({ mandate: { ...f, totalCap: 5000000 }, mandateHash: H1, delegateSignature: `0x${'55'.repeat(65)}` }), AgentServiceError)
  assert.throws(() => parsePreparedMandate({ mandate: f, mandateHash: H1, delegateSignature: '0x12' }), AgentServiceError)
  const list = parseServiceMandates({ mandates: [{ mandateHash: H1, delegateAddress: DELEGATE.toLowerCase(), mandate: f, status: 'ACTIVE', retiredReason: null, todayCalls: 4, createdAt: '2026-12-03T00:00:00.000Z', activatedAt: '2026-12-03T00:01:00.000Z', retiredAt: null }] })
  assert.equal(list[0].todayCalls, 4)
  assert.equal(list[0].delegateAddress, DELEGATE)
  assert.equal(list[0].activatedAtMs, Date.parse('2026-12-03T00:01:00.000Z'))
  assert.throws(() => parseServiceMandates({ mandates: [{ ...list[0], status: 'WEIRD', createdAt: 'x' }] }), AgentServiceError)

  const clients = parseClients({ clients: [{ id: 'a', redirectHost: 'claude.ai', name: null, createdAt: '2026-12-03T00:00:00Z', lastUsedAt: null, firstAuthorizedAt: '2026-12-03T00:00:00Z', lastAuthorizedAt: '2026-12-03T00:00:00Z', activeAuthorizations: 1, status: 'active', autonomous: true }, { id: 'b', redirectHost: 'claude.ai', name: null, createdAt: '2026-12-03T00:00:00Z', lastUsedAt: null, firstAuthorizedAt: '2026-12-03T00:00:00Z', lastAuthorizedAt: '2026-12-03T00:00:00Z', activeAuthorizations: 1, status: 'active' }] })
  assert.deepEqual(clients.map((c) => c.autonomous), [true, false], '沒有欄位時預設關閉')

  const base = { macaroon_id: '11111111-1111-4111-8111-111111111111', provider: '0x1', state: 'active', strict: false, price_per_call: '1', max_lock: '1', spent: '0', calls: 0 }
  const [owned, delegated, snake] = parseCredentials({ credentials: [base, { ...base, delegated: true, mandateHash: H1, signer: DELEGATE.toLowerCase() }, { ...base, delegated: true, mandate_hash: H1 }] })
  assert.deepEqual([owned.delegated, owned.mandateHash, owned.signer], [false, null, null])
  assert.deepEqual([delegated.delegated, delegated.mandateHash, delegated.signer], [true, H1, DELEGATE])
  assert.equal(snake.mandateHash, H1)
  assert.throws(() => parseCredentials({ credentials: [{ ...base, mandateHash: 'bad' }] }), AgentServiceError)
})

test('代理服務客戶端：prepare、清單、銷毀、自主付款開關、同意頁的 autonomous 欄位（以假的 fetch 檢查送出的內容）', async () => {
  const sent = []
  const store = new AgentSessionStore()
  store.set({ token: 't', address: OWNER, expiresAtMs: Date.now() + 3_600_000 })
  const respond = (url, init) => {
    sent.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization })
    const json = (b, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => b })
    if (url.endsWith('/console/mandates/prepare')) return json({ mandate: fields(), mandateHash: H1, delegateSignature: `0x${'55'.repeat(65)}` }, 201)
    if (url.endsWith('/console/mandates')) return json({ mandates: [] })
    if (url.includes('/retire')) return json({ ok: true, status: 'RETIRED' })
    if (url.endsWith('/autonomous')) return json({ ok: true, autonomous: JSON.parse(init.body).enabled })
    if (url.endsWith('/console/oauth/consent')) return json({ redirect_url: 'https://claude.ai/api/mcp/auth_callback?code=1', approved: JSON.parse(init.body).approve })
    return json({}, 404)
  }
  const client = createAgentServiceClient({ baseUrl: 'https://agent.example.com', store, fetchImpl: async (url, init) => respond(url, init) })
  const prepared = await client.prepareMandate({ maxPerLock: BigInt(1_000_000), totalCap: BigInt(5_000_000), validAfter: NOW, expiresAt: NOW + 100, registerBy: NOW + 50 })
  assert.equal(prepared.mandateHash, H1)
  assert.deepEqual(sent[0].body, { maxPerLock: '1000000', totalCap: '5000000', validAfter: NOW, expiresAt: NOW + 100, registerBy: NOW + 50 }, '金額是字串，不帶擁有者')
  assert.equal(sent[0].auth, 'Bearer t')
  assert.deepEqual(await client.listMandates(), [])
  await client.retireMandate(H1.toUpperCase().replace('0X', '0x'))
  assert.ok(sent.at(-1).url.endsWith(`/console/mandates/${H1}/retire`), '編號轉小寫')
  await assert.rejects(() => client.retireMandate('nope'), (e) => e.code === 'not_found')
  assert.equal(await client.setClientAutonomous('abc', true), true)
  assert.deepEqual(sent.at(-1).body, { enabled: true })
  assert.equal(await client.setClientAutonomous('abc', false), false)
  await assert.rejects(() => client.setClientAutonomous('a/b', true), (e) => e.code === 'not_found')

  const request = { requestId: 'r1', client: { id: 'c', name: null, redirectHost: 'claude.ai', createdAtMs: 1 }, redirectUri: 'https://claude.ai/api/mcp/auth_callback', resource: null, expiresAtMs: Date.now() + 60_000 }
  await client.consent(request, true)
  assert.deepEqual(sent.at(-1).body, { request_id: 'r1', approve: true }, '預設不送 autonomous（關閉）')
  await client.consent(request, true, { autonomous: true })
  assert.deepEqual(sent.at(-1).body, { request_id: 'r1', approve: true, autonomous: true })
  await client.consent(request, false, { autonomous: true })
  assert.deepEqual(sent.at(-1).body, { request_id: 'r1', approve: false }, '拒絕時不帶 autonomous')
})

// ── 錯誤碼 ──────────────────────────────────────────────────────────────────

test('錯誤碼：新增的 Gateway 碼都有中英文說明；40057／40059 附原因碼；40914 帶 expected', () => {
  const CJK = /[㐀-鿿]/
  const codes = [40057, 40058, 40059, 40060, 40306, 40307, 40308, 40406, 40407, 40910, 40911, 40912, 40913, 40914, 42903, 50304]
  for (const code of codes) {
    setCurrentLang('zh-TW')
    const zh = new ApiError({ kind: 'http', status: 400, code }).message
    assert.ok(CJK.test(zh), `${code}: ${zh}`)
    setCurrentLang('en')
    const en = new ApiError({ kind: 'http', status: 400, code }).message
    assert.ok(!CJK.test(en), `${code}: ${en}`)
  }
  setCurrentLang('zh-TW')
  const e = buildHttpError(400, { code: 40057, message: 'x', reason: 'register_by_passed' }, { get: () => null })
  assert.equal(e.reason, 'register_by_passed')
  assert.match(describeApiError(e), /register_by_passed/)
  const bad = buildHttpError(400, { code: 40057, reason: '<script>' }, { get: () => null })
  assert.equal(bad.reason, null, '不是固定格式的原因碼不顯示')
  const v = buildHttpError(409, { code: 40914, expected: 4 }, { get: () => null })
  assert.equal(v.expected, 4)
  assert.equal(buildHttpError(409, { code: 40914, expected: -1 }, { get: () => null }).expected, null)
})

test('錯誤碼：代理服務的 invalid_mandate、too_many_prepared 有中英文說明', () => {
  const CJK = /[㐀-鿿]/
  for (const code of ['invalid_mandate', 'too_many_prepared']) {
    setCurrentLang('zh-TW')
    const zh = describeAgentServiceError(new AgentServiceError('http', { status: 400, code }))
    assert.ok(CJK.test(zh) && !zh.includes(code), zh)
    setCurrentLang('en')
    const en = describeAgentServiceError(new AgentServiceError('http', { status: 400, code }))
    assert.ok(!CJK.test(en) && !en.includes(code), en)
  }
  setCurrentLang('zh-TW')
})

// ── 錢包條件 ────────────────────────────────────────────────────────────────

const gate = (over = {}) => ({
  hasPin: true, environmentReady: true, viewMode: 'wallet', walletStatus: 'connected', accountKind: 'eoa', isEmbedded: false, walletChainId: 84532, expectedChainId: 84532, ...over,
})

test('簽委託與政策：外部錢包可以；Email 錢包（內嵌）、合約錢包、唯讀、沒有釘選、環境未就緒都不行', () => {
  assert.equal(mandateBlockReason(gate()), null)
  assert.equal(mandateBlockReason(gate({ isEmbedded: true, accountKind: 'eoa' })), 'embedded_wallet')
  assert.equal(mandateBlockReason(gate({ isEmbedded: true, walletChainId: 1 })), 'embedded_wallet')
  assert.equal(mandateBlockReason(gate({ accountKind: 'contract' })), 'contract_wallet')
  assert.equal(mandateBlockReason(gate({ viewMode: 'watch' })), 'read_only')
  assert.equal(mandateBlockReason(gate({ hasPin: false })), 'no_pin')
  assert.equal(mandateBlockReason(gate({ environmentReady: false })), 'environment')
  assert.equal(mandateBlockReason(gate({ walletStatus: 'disconnected', viewMode: 'none' })), 'no_wallet')
  assert.equal(mandateBlockReason(gate({ walletStatus: 'loading' })), 'wallet_loading')
})

test('簽委託與政策：連錯鏈不擋（送出時才切鏈並確認 EOA）；在部署鏈上但帳戶型別未確認時擋', () => {
  assert.equal(mandateBlockReason(gate({ walletChainId: 1, accountKind: 'unknown' })), null)
  assert.equal(mandateBlockReason(gate({ accountKind: 'unknown' })), 'kind_unknown')
})

test('簽委託與政策：每個原因都有中英文說明（英文不含中文）；Email 錢包只有一行原因', () => {
  const CJK = /[㐀-鿿]/
  for (const reason of ['embedded_wallet', 'no_pin', 'environment', 'read_only', 'wallet_loading', 'wallet_unavailable', 'no_wallet', 'contract_wallet', 'kind_unknown']) {
    setCurrentLang('zh-TW')
    assert.ok(CJK.test(mandateBlockMessage(reason)), reason)
    setCurrentLang('en')
    assert.ok(!CJK.test(mandateBlockMessage(reason)), `${reason}: ${mandateBlockMessage(reason)}`)
  }
  setCurrentLang('zh-TW')
  assert.ok(!mandateBlockMessage('embedded_wallet').includes('\n'))
})
