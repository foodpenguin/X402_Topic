import assert from 'node:assert/strict'
import { test } from 'node:test'
import { domainSeparator, getAddress, recoverTypedDataAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { ApprovalApiError } from '../agent-approvals.ts'
import { macaroonIdToBytes32 } from '../agent-typed-data.ts'
import {
  ApprovalFlow,
  assessPayee,
  assessProvider,
  capRange,
  checkExactTypedData,
  chooseCap,
  parseCapInput,
  requiredAcksOf,
  secondsRemaining,
  startAvailability,
} from '../agent-approval-flow.ts'
import { ApiError } from '../api/errors.ts'
import { setCurrentLang } from '../i18n.ts'

// ── 共用的假資料 ────────────────────────────────────────────────────────────

const OWNER_KEY = `0x${'01'.repeat(32)}`
const owner = privateKeyToAccount(OWNER_KEY)
const OTHER = privateKeyToAccount(`0x${'02'.repeat(32)}`)
const PROVIDER = getAddress('0x00000000000000000000000000000000000000a1')
const VAULT = getAddress('0x00000000000000000000000000000000000000b2')
const USDC = getAddress('0x00000000000000000000000000000000000000c3')
const PAY_TO = getAddress('0x00000000000000000000000000000000000000d4')
const CHAIN_ID = 84532
const NOW_MS = 1_800_000_000_000
const NOW_SEC = NOW_MS / 1000
const UUID = '11111111-2222-4333-8444-555555555555'
const DEVICE = 'device_abcdef0123456789'
const PIN = { chainId: CHAIN_ID, vault: VAULT, exitManager: VAULT, registry: VAULT, dispute: VAULT, depositRouter: null, quoter: null, weth: null, crosschain: null }
const ENDPOINT = 'https://api.provider.example/v1'
const USDC_DOMAIN = { name: 'USDC', version: '2', chainId: CHAIN_ID, verifyingContract: USDC }
const SEPARATOR = domainSeparator({ domain: USDC_DOMAIN })

function makeView(over = {}) {
  return {
    id: 'req_1',
    kind: 'settle402',
    status: 'PENDING',
    clientId: 'client_1',
    provider: PROVIDER,
    payTo: PROVIDER,
    endpointUrl: ENDPOINT,
    endpointHost: 'api.provider.example',
    method: 'POST',
    path: '/chat',
    pricePerCall: '1000000',
    suggestedCap: '1000000',
    strict: true,
    reason: 'try the API',
    createdAtMs: NOW_MS - 60_000,
    expiresAtMs: NOW_MS + 840_000,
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
    completedAtMs: null,
    fetchedAtMs: NOW_MS,
    ...over,
  }
}

const ownerLock = { deviceId: DEVICE, expiresAtMs: NOW_MS + 300_000, expired: false, heldByThisDevice: true }

/**
 * 假的代理服務：把請求當成一個小狀態機，記下呼叫順序。pollScript 是 deliver／submit 之後 GET 依序看到的狀態。
 */
function fakeService(initial, opts = {}) {
  let view = { ...initial }
  const calls = []
  const pollScript = opts.pollScript ?? ['EXECUTING', 'DONE']
  let polls = 0
  const rec = (name, ...args) => calls.push([name, ...args])
  const api = {
    calls,
    get view() {
      return view
    },
    async list() {
      return [view]
    },
    async get() {
      rec('get')
      if (view.status === 'EXECUTING') {
        const next = pollScript[Math.min(polls, pollScript.length - 1)]
        polls++
        if (next !== 'EXECUTING') {
          view = {
            ...view,
            status: next,
            ...(next === 'FAILED' ? { failure: { code: 'price_changed', reason: 'x' } } : {}),
            ...(next === 'UNKNOWN' ? { failure: { code: 'unknown_in_flight', reason: 'x' } } : {}),
            ...(next === 'DONE' ? { result: { httpStatus: 200, ok: true, spent: '1000000', seq: '1', macaroonId: UUID, transaction: null, payTo: null, amount: null, payer: null } } : {}),
          }
        }
      }
      return view
    },
    async lock() {
      rec('lock')
      if (opts.lockError) throw opts.lockError
      view = { ...view, status: view.status === 'PENDING' ? 'DEVICE_LOCKED' : view.status, lock: ownerLock }
      return view
    },
    async reprobe() {
      rec('reprobe')
      const probe = opts.probe ?? { price: view.pricePerCall, previousPrice: view.pricePerCall, priceChanged: false, endpointChanged: false, previousEndpoint: view.endpointUrl, provider: { address: PROVIDER, endpointUrl: view.endpointUrl, stake: '5000000', isActive: true }, suggestedCap: view.suggestedCap, payToChanged: false, previousPayTo: null, payTo: null }
      if (probe.priceChanged) view = { ...view, pricePerCall: probe.price, suggestedCap: probe.suggestedCap ?? probe.price }
      if (probe.endpointChanged) view = { ...view, endpointUrl: probe.provider.endpointUrl }
      if (probe.payToChanged) view = { ...view, payTo: probe.payTo }
      return { view, probe }
    },
    async markPrepared(_id, _device, macaroonId) {
      rec('markPrepared', macaroonId)
      view = { ...view, status: 'PREPARED', macaroonId, macaroonIdHash: macaroonIdToBytes32(macaroonId) }
      return view
    },
    async issueSessionKey(_id, _device, macaroonId) {
      rec('issueSessionKey', macaroonId)
      view = { ...view, status: 'CREDENTIAL_ISSUED', sessionKeyAddress: opts.sessionKeyAddress ?? OTHER.address }
      return { sessionKeyAddress: view.sessionKeyAddress, macaroonIdHash: opts.sessionKeyHash ?? macaroonIdToBytes32(macaroonId) }
    },
    async deliver(_id, _device, body) {
      rec('deliver', body)
      const err = opts.deliverErrors?.shift()
      if (err) {
        // 伺服器其實已經受理了（重送時回 invalid_state）：請求已在執行
        if (err.details?.status === 'EXECUTING') {
          view = { ...view, status: 'EXECUTING' }
          polls = 0
        }
        throw err
      }
      view = { ...view, status: 'EXECUTING' }
      polls = 0
      return view
    },
    async exactTypedData() {
      rec('exactTypedData')
      const err = opts.typedDataErrors?.shift()
      if (err) {
        if (opts.afterTypedDataError) view = opts.afterTypedDataError(view)
        throw err
      }
      const message = opts.exactMessage ?? { from: owner.address, to: view.payTo, value: view.pricePerCall, validAfter: String(NOW_SEC - 60), validBefore: String(NOW_SEC + 300), nonce: `0x${'ab'.repeat(32)}` }
      view = { ...view, status: 'PREPARED' }
      return { view, typedData: { domain: opts.exactDomain ?? USDC_DOMAIN, types: {}, primaryType: 'TransferWithAuthorization', message }, payTo: view.payTo, amount: view.pricePerCall, validBefore: message.validBefore }
    },
    async exactSubmit(_id, _device, body) {
      rec('exactSubmit', body)
      const err = opts.submitErrors?.shift()
      if (err) throw err
      view = { ...view, status: 'EXECUTING' }
      polls = 0
      return view
    },
    async reject() {
      rec('reject')
      view = { ...view, status: 'REJECTED' }
      return { view, warning: opts.rejectWarning ?? null }
    },
  }
  return api
}

function fakeGateway(opts = {}) {
  const calls = []
  const api = {
    calls,
    async prepare(args) {
      calls.push(['prepare', args])
      const mutate = opts.prepare ?? ((x) => x)
      const la = mutate({
        user: args.userAddress,
        provider: args.providerAddress,
        macaroonId: macaroonIdToBytes32(UUID),
        maxCap: args.maxCapAmount,
        chainId: String(args.chainId),
        expiresAt: String(NOW_SEC + args.ttlSeconds),
        nonce: '12345',
      })
      return { macaroonUuid: UUID, lockAuthorization: la, prepareExpiresAt: NOW_SEC + 120 }
    },
    async issue(args) {
      calls.push(['issue', args])
      const la = args.lockAuthorization
      const cap = opts.issuedCap ?? la.maxCap
      return {
        macaroonId: UUID,
        macaroonIdHash: macaroonIdToBytes32(UUID),
        lockedAmount: cap,
        expiresAt: Number(la.expiresAt),
        paymentPayload: { x402Version: 2, payload: { authorization: { ...la, maxCap: cap }, signature: args.userSignature, gatewayAttestation: '0x00' } },
        replay: false,
      }
    },
    async serverNowSec() {
      return NOW_SEC
    },
    async availableBalance() {
      return opts.balance === undefined ? BigInt(10_000_000) : opts.balance
    },
  }
  return api
}

function fakeChain(opts = {}) {
  return {
    async readProvider() {
      if (opts.readError) throw new Error('rpc down')
      return (
        opts.provider ?? { registered: true, isActive: true, endpointUrl: ENDPOINT, stakeAmount: BigInt(5_000_000), registeredAt: NOW_SEC - 30 * 86400, cooldownEnd: 0 }
      )
    },
    async readUsdc() {
      return { usdc: USDC, domainSeparator: opts.separator ?? SEPARATOR }
    },
  }
}

/** 假錢包：記下每一次簽名請求，真的用測試金鑰簽（viem 的確定性簽名） */
function fakeSigner(opts = {}) {
  const requests = []
  const account = opts.account ?? owner
  return {
    requests,
    account: account.address,
    async signTypedData(typed) {
      requests.push(typed)
      if (opts.reject?.(requests.length)) throw Object.assign(new Error('User rejected the request.'), { code: 4001 })
      return account.signTypedData(typed)
    },
  }
}

function makeFlow(view, parts = {}) {
  const service = parts.service ?? fakeService(view, parts.serviceOpts)
  const gateway = parts.gateway ?? fakeGateway(parts.gatewayOpts)
  const chain = parts.chain ?? fakeChain(parts.chainOpts)
  const signer = parts.signer ?? fakeSigner(parts.signerOpts)
  const events = []
  // afterSigning（登出 Privy）被呼叫時，代理服務已經收到哪些呼叫：用來確認登出在交付之後
  const callsAtLogout = []
  // 每次 afterSigning 收到的 flowContinues（true：交付後流程還要輪詢，呼叫端暫時保留代理服務的登入）
  const logoutContinues = []
  // 時鐘只在 sleep 時前進（輪詢逾時、自動重試的等待都靠它，測試不必真的等）
  const clock = { t: NOW_MS }
  const flow = new ApprovalFlow(
    {
      service,
      gateway,
      chain,
      getSigner: async () => {
        events.push('getSigner')
        return signer
      },
      owner: owner.address,
      deviceId: DEVICE,
      pin: parts.pin === undefined ? PIN : parts.pin,
      getAllowlist: () => parts.allowlist ?? [],
      afterSigning: (info) => {
        events.push('afterSigning')
        callsAtLogout.push(service.calls.map((c) => c[0]))
        logoutContinues.push(info?.flowContinues)
      },
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms
      },
      pollIntervalMs: 1,
      pollTimeoutMs: parts.pollTimeoutMs ?? 10_000,
    },
    service.view,
  )
  return { flow, service, gateway, chain, signer, events, clock, callsAtLogout, logoutContinues }
}

/** exact 的收款地址由代理服務轉述、無法獨立驗證，一律要擁有者確認：測試中 begin 之後先勾選 */
async function beginAcked(flow) {
  await flow.begin()
  if (flow.getState().review?.requiredAcks.includes('payee')) flow.setAck('payee', true)
}

const names = (calls) => calls.map((c) => c[0])

// ── 圈存上限 ────────────────────────────────────────────────────────────────

test('capRange／chooseCap：嚴格模式固定等於單次價格，非嚴格只能在單次價格與服務建議的上限之間', () => {
  const strict = capRange(makeView({ strict: true, pricePerCall: '1000000', suggestedCap: '5000000' }))
  assert.deepEqual([strict.strict, strict.min, strict.max, strict.chosen], [true, BigInt(1000000), BigInt(1000000), BigInt(1000000)])
  assert.deepEqual(chooseCap(strict, BigInt(1000000)), { ok: true, cap: BigInt(1000000) })
  assert.deepEqual(chooseCap(strict, BigInt(2000000)), { ok: false, code: 'strict_fixed' })

  const loose = capRange(makeView({ strict: false, pricePerCall: '1000000', suggestedCap: '5000000' }))
  assert.equal(loose.max, BigInt(5000000))
  assert.equal(loose.chosen, BigInt(5000000))
  assert.deepEqual(chooseCap(loose, BigInt(3000000)), { ok: true, cap: BigInt(3000000) })
  assert.deepEqual(chooseCap(loose, BigInt(999999)), { ok: false, code: 'below_price' })
  assert.deepEqual(chooseCap(loose, BigInt(5000001)), { ok: false, code: 'above_limit' })
  // 服務建議的上限比單價還低（不合理的資料）：不低於單價
  assert.equal(capRange(makeView({ strict: false, pricePerCall: '2000000', suggestedCap: '1' })).max, BigInt(2000000))
})

// ── 供應商與收款方的評估 ────────────────────────────────────────────────────

const registered = { registered: true, isActive: true, endpointUrl: ENDPOINT, stakeAmount: BigInt(5_000_000), registeredAt: NOW_SEC - 30 * 86400, cooldownEnd: 0 }
const codes = (a) => a.findings.map((f) => f.code)

test('assessProvider：註冊夠久、有質押、端點相符：沒有任何警示', () => {
  const a = assessProvider({ view: makeView(), onchain: registered, nowSec: NOW_SEC })
  assert.deepEqual(a.findings, [])
  assert.equal(a.blocking, false)
  assert.equal(a.chainHost, 'api.provider.example')
})

test('assessProvider：新註冊、零質押、解除質押中都是需要確認的強警示（不擋下）', () => {
  const a = assessProvider({
    view: makeView(),
    onchain: { ...registered, registeredAt: NOW_SEC - 3600, stakeAmount: BigInt(0), cooldownEnd: NOW_SEC + 100 },
    nowSec: NOW_SEC,
  })
  assert.deepEqual(codes(a), ['recently_registered', 'zero_stake', 'unstaking'])
  assert.ok(a.findings.every((f) => f.ack === 'provider' && !f.blocking))
  assert.equal(a.blocking, false)
})

test('assessProvider：鏈上端點與代理服務轉述的不同、未註冊、已停用、讀鏈失敗都擋下，且主機以鏈上為準', () => {
  const mismatch = assessProvider({ view: makeView({ endpointUrl: 'https://evil.example/' }), onchain: registered, nowSec: NOW_SEC })
  assert.ok(mismatch.blocking)
  assert.deepEqual(codes(mismatch), ['endpoint_mismatch'])
  assert.equal(mismatch.chainHost, 'api.provider.example')
  assert.deepEqual(codes(assessProvider({ view: makeView(), onchain: { ...registered, registered: false }, nowSec: NOW_SEC })), ['provider_not_registered'])
  assert.deepEqual(codes(assessProvider({ view: makeView(), onchain: { ...registered, isActive: false }, nowSec: NOW_SEC })), ['provider_inactive'])
  const unreadable = assessProvider({ view: makeView(), onchain: null, nowSec: NOW_SEC })
  assert.ok(unreadable.blocking)
  assert.deepEqual(codes(unreadable), ['provider_unreadable'])
})

test('assessPayee：收款地址無法獨立驗證，一律要擁有者確認（不論主機是否可解析）', () => {
  const ok = assessPayee({ endpointUrl: 'https://api.provider.example/pay' })
  assert.equal(ok.host, 'api.provider.example')
  assert.equal(ok.finding.code, 'payee_unverified')
  assert.equal(ok.finding.level, 'warn')
  assert.equal(ok.finding.ack, 'payee')
  assert.equal(ok.finding.blocking, false)
  const bad = assessPayee({ endpointUrl: 'not a url' })
  assert.equal(bad.host, null)
  assert.equal(bad.finding.ack, 'payee')
})

// ── 白名單 ──────────────────────────────────────────────────────────────────

const wl = (over = {}) => ({ id: 'w1', kind: 'address', value: PROVIDER, label: 'My provider', createdAt: '2026-12-03T00:00:00.000Z', ...over })
const warnOnchain = { ...registered, registeredAt: NOW_SEC - 3600, stakeAmount: BigInt(0), cooldownEnd: NOW_SEC + 100 }

test('assessProvider：供應商地址在白名單內：警示照常顯示，但不再要求勾選（ack 為 null），並帶出符合的項目', () => {
  const entry = wl()
  const a = assessProvider({ view: makeView(), onchain: warnOnchain, nowSec: NOW_SEC, allowlist: [entry] })
  assert.deepEqual(codes(a), ['recently_registered', 'zero_stake', 'unstaking'])
  assert.ok(a.findings.every((f) => f.ack === null && !f.blocking && f.level === 'warn'))
  assert.equal(a.allowlisted, entry)
  assert.equal(a.blocking, false)
  assert.deepEqual(requiredAcksOf({ hasChanges: false, provider: a, payee: null }), [])
  // 沒有白名單：照舊要勾選
  const plain = assessProvider({ view: makeView(), onchain: warnOnchain, nowSec: NOW_SEC })
  assert.ok(plain.findings.every((f) => f.ack === 'provider'))
  assert.equal(plain.allowlisted, null)
  assert.deepEqual(requiredAcksOf({ hasChanges: false, provider: plain, payee: null }), ['provider'])
})

test('assessProvider：以鏈上登記的端點主機比對網址項目；連接埠不同不符合；代理服務轉述的端點不能拿來比對', () => {
  const byHost = wl({ kind: 'url', value: 'api.provider.example', label: 'Host' })
  const hostHit = assessProvider({ view: makeView({ provider: OTHER.address }), onchain: warnOnchain, nowSec: NOW_SEC, allowlist: [byHost] })
  assert.equal(hostHit.allowlisted, byHost)
  // 只以網址相符：別人可以另外註冊同主機的新供應商，所以「註冊不到 7 天」仍要勾選，其他警示免除
  assert.deepEqual(hostHit.findings.map((f) => [f.code, f.ack]), [['recently_registered', 'provider'], ['zero_stake', null], ['unstaking', null]])
  assert.deepEqual(requiredAcksOf({ hasChanges: false, provider: hostHit, payee: null }), ['provider'])
  const oldOnchain = { ...warnOnchain, registeredAt: NOW_SEC - 30 * 86400 }
  const oldHit = assessProvider({ view: makeView({ provider: OTHER.address }), onchain: oldOnchain, nowSec: NOW_SEC, allowlist: [byHost] })
  assert.deepEqual(requiredAcksOf({ hasChanges: false, provider: oldHit, payee: null }), [])
  const wrongPort = wl({ kind: 'url', value: 'api.provider.example:8443' })
  const noMatch = assessProvider({ view: makeView({ provider: OTHER.address }), onchain: warnOnchain, nowSec: NOW_SEC, allowlist: [wrongPort] })
  assert.equal(noMatch.allowlisted, null)
  assert.ok(noMatch.findings.every((f) => f.ack === 'provider'))
  // 鏈上登記的是 api.provider.example；請求轉述成 evil.example：端點不符擋下，白名單裡存 evil.example 也不會因此符合
  const spoof = assessProvider({ view: makeView({ provider: OTHER.address, endpointUrl: 'https://evil.example/' }), onchain: warnOnchain, nowSec: NOW_SEC, allowlist: [wl({ kind: 'url', value: 'evil.example' })] })
  assert.equal(spoof.allowlisted, null)
  assert.ok(spoof.blocking)
})

test('assessProvider：在白名單內，擋下核准的檢查照樣擋（讀不到、沒註冊、已停用、端點不符）', () => {
  const allowlist = [wl(), wl({ id: 'w2', kind: 'url', value: 'api.provider.example' })]
  const unreadable = assessProvider({ view: makeView(), onchain: null, nowSec: NOW_SEC, allowlist })
  assert.ok(unreadable.blocking)
  assert.deepEqual(codes(unreadable), ['provider_unreadable'])
  assert.equal(unreadable.allowlisted, null)
  const unregistered = assessProvider({ view: makeView(), onchain: { ...registered, registered: false }, nowSec: NOW_SEC, allowlist })
  assert.deepEqual(codes(unregistered), ['provider_not_registered'])
  assert.ok(unregistered.blocking)
  const inactive = assessProvider({ view: makeView(), onchain: { ...registered, isActive: false }, nowSec: NOW_SEC, allowlist })
  assert.deepEqual(codes(inactive), ['provider_inactive'])
  assert.ok(inactive.blocking)
  const mismatch = assessProvider({ view: makeView({ endpointUrl: 'https://evil.example/' }), onchain: registered, nowSec: NOW_SEC, allowlist })
  assert.deepEqual(codes(mismatch), ['endpoint_mismatch'])
  assert.ok(mismatch.blocking)
})

test('assessPayee：收款地址或目標主機在白名單內：資訊提示、不需要確認；不符合就照舊要確認', () => {
  const byAddress = wl({ value: PAY_TO })
  const a = assessPayee({ endpointUrl: 'https://api.provider.example/pay', payTo: PAY_TO, allowlist: [byAddress] })
  assert.equal(a.allowlisted, byAddress)
  assert.equal(a.finding.code, 'payee_allowlisted')
  assert.equal(a.finding.level, 'info')
  assert.equal(a.finding.ack, null)
  assert.equal(a.finding.blocking, false)
  assert.deepEqual(requiredAcksOf({ hasChanges: false, provider: null, payee: a }), [])

  const byHost = wl({ kind: 'url', value: 'api.provider.example' })
  assert.equal(assessPayee({ endpointUrl: 'https://api.provider.example/pay', payTo: PAY_TO, allowlist: [byHost] }).allowlisted, byHost)

  for (const miss of [wl({ value: PROVIDER }), wl({ kind: 'url', value: 'api.provider.example:8443' }), wl({ kind: 'url', value: 'other.example' })]) {
    const b = assessPayee({ endpointUrl: 'https://api.provider.example/pay', payTo: PAY_TO, allowlist: [miss] })
    assert.equal(b.allowlisted, null)
    assert.equal(b.finding.code, 'payee_unverified')
    assert.equal(b.finding.ack, 'payee')
  }
  assert.equal(assessPayee({ endpointUrl: 'https://api.provider.example/pay', payTo: PAY_TO, allowlist: [] }).finding.ack, 'payee')
})

test('settle402 流程：供應商在白名單內，警示不需勾選就能核准；空白名單時要先勾選', async () => {
  const chainOpts = { provider: warnOnchain }
  const withList = makeFlow(makeView(), { chainOpts, allowlist: [wl()] })
  await withList.flow.begin()
  const s = withList.flow.getState()
  assert.equal(s.phase, 'review')
  assert.deepEqual(s.review.requiredAcks, [])
  assert.equal(s.review.provider.allowlisted.label, 'My provider')
  assert.equal(s.review.provider.findings.length, 3)
  await withList.flow.approve()
  assert.equal(withList.flow.getState().phase, 'finished')

  const empty = makeFlow(makeView(), { chainOpts, allowlist: [] })
  await empty.flow.begin()
  assert.deepEqual(empty.flow.getState().review.requiredAcks, ['provider'])
  await empty.flow.approve()
  assert.equal(empty.flow.getState().failure.code, 'ack_required')
  assert.equal(empty.signer.requests.length, 0)
})

test('settle402 流程：在白名單內但供應商已停用：仍然擋下，不能核准', async () => {
  const t = makeFlow(makeView(), { chainOpts: { provider: { ...registered, isActive: false } }, allowlist: [wl()] })
  await t.flow.begin()
  assert.equal(t.flow.getState().review.blockers.length, 1)
  await t.flow.approve()
  assert.equal(t.signer.requests.length, 0)
  assert.notEqual(t.flow.getState().phase, 'finished')
})

// ── settle402：正常路徑 ──────────────────────────────────────────────────────

test('settle402：begin 依序 lock、reprobe、讀鏈核對，進入 review；沒有警示時不需要任何確認', async () => {
  const { flow, service } = makeFlow(makeView())
  await flow.begin()
  const s = flow.getState()
  assert.equal(s.phase, 'review')
  assert.deepEqual(names(service.calls), ['lock', 'reprobe'])
  assert.deepEqual(s.review.requiredAcks, [])
  assert.equal(s.review.hasChanges, false)
  assert.equal(s.review.provider.chainHost, 'api.provider.example')
  assert.equal(s.review.balance, BigInt(10_000_000))
  assert.deepEqual(s.steps.slice(0, 3).map((x) => x.state), ['done', 'done', 'done'])
})

test('settle402：核准的完整流程——prepare 之後立即回填、簽 LockAuthorization 與 SessionKey、簽完才呼叫 afterSigning、交付後輪詢到 DONE', async () => {
  const { flow, service, gateway, signer, events } = makeFlow(makeView())
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(s.view.status, 'DONE')
  assert.equal(s.failure, null)

  // 呼叫順序：prepare 之後「立即」markPrepared，再簽名與簽發，最後才 session-key 與 deliver
  const all = [...service.calls.map((c) => c[0])]
  assert.deepEqual(all.slice(0, 4), ['lock', 'reprobe', 'lock', 'markPrepared'])
  assert.ok(all.indexOf('markPrepared') < all.indexOf('issueSessionKey'))
  assert.ok(all.indexOf('issueSessionKey') < all.indexOf('deliver'))
  assert.deepEqual(names(gateway.calls), ['prepare', 'issue'])
  assert.deepEqual(gateway.calls[0][1], { userAddress: owner.address, providerAddress: PROVIDER, maxCapAmount: '1000000', ttlSeconds: 1200, chainId: CHAIN_ID })

  // 兩次簽名：型別在白名單內，domain 是釘選的 Vault，簽名者是擁有者
  assert.deepEqual(signer.requests.map((r) => r.primaryType), ['LockAuthorization', 'SessionKey'])
  for (const r of signer.requests) {
    assert.equal(r.domain.verifyingContract, VAULT)
    assert.equal(r.domain.chainId, CHAIN_ID)
    assert.equal(await recoverTypedDataAddress({ ...r, signature: await owner.signTypedData(r) }), owner.address)
  }
  const lockMsg = signer.requests[0].message
  assert.equal(lockMsg.maxCap, BigInt(1000000))
  assert.equal(lockMsg.user, owner.address)
  assert.equal(lockMsg.provider, PROVIDER)
  assert.equal(lockMsg.macaroonId, macaroonIdToBytes32(UUID))
  const grantMsg = signer.requests[1].message
  assert.equal(grantMsg.sessionKey, OTHER.address)
  assert.equal(grantMsg.macaroonId, macaroonIdToBytes32(UUID))

  // 交付的內容
  const deliver = service.calls.find((c) => c[0] === 'deliver')[1]
  assert.equal(deliver.macaroonId, UUID)
  assert.equal(deliver.maxCap, '1000000')
  assert.equal(deliver.grant.grant.sessionKey, OTHER.address)
  assert.equal(deliver.grant.grant.macaroonId, macaroonIdToBytes32(UUID))
  assert.equal(deliver.grant.grant.expiresAt, String(NOW_SEC + 1200))
  assert.ok(/^0x[0-9a-f]+$/i.test(deliver.grant.signature))
  assert.equal(deliver.paymentPayload.payload.authorization.maxCap, '1000000')

  // afterSigning 在兩個簽名都完成、而且交付之後，只有一次
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  assert.equal(s.signingDone, true)
  assert.deepEqual(s.steps.map((x) => x.state), s.steps.map(() => 'done'))
})

// ── prepare 回傳的授權與請求不符：拒簽 ─────────────────────────────────────────

for (const [label, mutate, code] of [
  ['圈存上限比核准的高', (la) => ({ ...la, maxCap: '2000000' }), 'lock_max_cap_mismatch'],
  ['供應商不同', (la) => ({ ...la, provider: OTHER.address }), 'lock_provider_mismatch'],
  ['使用者不是目前的錢包', (la) => ({ ...la, user: OTHER.address }), 'lock_user_mismatch'],
  ['鏈不同', (la) => ({ ...la, chainId: '1' }), 'lock_chain_mismatch'],
  ['有效期被拉長', (la) => ({ ...la, expiresAt: String(Number(la.expiresAt) + 3000) }), 'lock_expires_too_late'],
  ['有效期所剩無幾', (la) => ({ ...la, expiresAt: String(NOW_SEC + 100) }), 'lock_expires_too_early'],
  ['macaroonId 與配發的 UUID 不符', (la) => ({ ...la, macaroonId: `0x${'cd'.repeat(32)}` }), 'lock_macaroon_id_mismatch'],
]) {
  test(`prepare 回傳的授權不符（${label}）：不簽名、不簽發、不交付，而且不能重試`, async () => {
    const { flow, service, gateway, signer, events } = makeFlow(makeView(), { gatewayOpts: { prepare: mutate } })
    await flow.begin()
    await flow.approve()
    const s = flow.getState()
    assert.equal(s.phase, 'failed')
    assert.equal(s.failure.code, code)
    assert.equal(s.failure.retryable, false)
    assert.equal(s.failure.step, 'prepare')
    assert.equal(signer.requests.length, 0)
    assert.ok(!names(gateway.calls).includes('issue'))
    assert.ok(!names(service.calls).includes('deliver'))
    assert.ok(!events.includes('afterSigning'))
    // 已經回填的 macaroonId 仍留在代理服務（換裝置時用來確認已取消）
    assert.ok(names(service.calls).includes('markPrepared'))
  })
}

test('Gateway 簽發的憑證與簽過的授權不符（圈存上限被改）：不交付給代理服務', async () => {
  const { flow, service } = makeFlow(makeView(), { gatewayOpts: { issuedCap: '9000000' } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.code, 'credential_mismatch')
  assert.ok(!names(service.calls).includes('deliver'))
  assert.ok(!names(service.calls).includes('issueSessionKey'))
})

test('代理服務回傳的會話金鑰資料與憑證不符：不簽 SessionKey', async () => {
  const { flow, signer, events } = makeFlow(makeView(), { serviceOpts: { sessionKeyHash: `0x${'ee'.repeat(32)}` } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.code, 'session_key_mismatch')
  assert.deepEqual(signer.requests.map((r) => r.primaryType), ['LockAuthorization'])
  // 已經請錢包簽過一次：流程停在這裡也要登出 Privy（不能因為「還沒簽完」就讓它留在已登入的狀態）
  assert.equal(events.filter((e) => e === 'afterSigning').length, 1)
})

test('錢包的帳戶不是登入代理服務的擁有者：不簽名', async () => {
  const { flow, signer, service } = makeFlow(makeView(), { signerOpts: { account: OTHER } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.failure.code, 'wallet_mismatch')
  assert.equal(signer.requests.length, 0)
  assert.ok(!names(service.calls).includes('deliver'))
})

test('沒有釘選的部署位址：不能簽（沒有獨立於 Gateway 的 Vault 位址可以核對）', async () => {
  const { flow, signer, gateway } = makeFlow(makeView(), { pin: null })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.review !== null && s.phase, 'review')
  assert.equal(s.failure.code, 'no_pin')
  assert.equal(signer.requests.length, 0)
  assert.equal(gateway.calls.length, 0)
})

// ── 價格改變、確認項目 ──────────────────────────────────────────────────────

test('價格改變：review 列出新舊價格，要擁有者勾選「變更」才能核准；沒勾就不會 prepare', async () => {
  const probe = { price: '2000000', previousPrice: '1000000', priceChanged: true, endpointChanged: false, previousEndpoint: ENDPOINT, provider: { address: PROVIDER, endpointUrl: ENDPOINT, stake: '5000000', isActive: true }, suggestedCap: '2000000', payToChanged: false, previousPayTo: null, payTo: null }
  const { flow, gateway, signer } = makeFlow(makeView(), { serviceOpts: { probe } })
  await flow.begin()
  const review = flow.getState().review
  assert.deepEqual(review.changes.price, { from: '1000000', to: '2000000' })
  assert.equal(review.hasChanges, true)
  assert.deepEqual(review.requiredAcks, ['changes'])
  assert.equal(review.cap.chosen, BigInt(2000000)) // 嚴格模式：上限等於「新的」單次價格

  await flow.approve()
  assert.equal(flow.getState().phase, 'review')
  assert.equal(flow.getState().failure.code, 'ack_required')
  assert.equal(gateway.calls.length, 0)
  assert.equal(signer.requests.length, 0)

  flow.setAck('changes', true)
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.deepEqual(gateway.calls[0][1].maxCapAmount, '2000000')
  assert.equal(signer.requests[0].message.maxCap, BigInt(2000000))
})

test('端點改變：同樣要確認；供應商零質押：要確認「供應商」；兩者都勾才能核准', async () => {
  const probe = { price: '1000000', previousPrice: '1000000', priceChanged: false, endpointChanged: true, previousEndpoint: 'https://old.example/', provider: { address: PROVIDER, endpointUrl: ENDPOINT, stake: '5000000', isActive: true }, suggestedCap: '1000000', payToChanged: false, previousPayTo: null, payTo: null }
  const { flow, gateway } = makeFlow(makeView(), { serviceOpts: { probe }, chainOpts: { provider: { ...registered, stakeAmount: BigInt(0) } } })
  await flow.begin()
  const review = flow.getState().review
  assert.deepEqual(review.changes.endpoint, { from: 'https://old.example/', to: ENDPOINT })
  assert.deepEqual(review.requiredAcks, ['changes', 'provider'])
  flow.setAck('changes', true)
  await flow.approve()
  assert.equal(flow.getState().failure.code, 'ack_required')
  assert.equal(gateway.calls.length, 0)
  flow.setAck('provider', true)
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
})

test('供應商核對有擋下的問題（鏈上端點與請求不同）：勾選也不能核准', async () => {
  const { flow, gateway, signer } = makeFlow(makeView(), { chainOpts: { provider: { ...registered, endpointUrl: 'https://real.example/' } } })
  await flow.begin()
  const review = flow.getState().review
  assert.equal(review.blockers.length, 1)
  assert.equal(review.blockers[0].code, 'endpoint_mismatch')
  await flow.approve()
  assert.equal(flow.getState().failure.code, 'blocked')
  assert.equal(gateway.calls.length, 0)
  assert.equal(signer.requests.length, 0)
})

test('讀鏈失敗：不能核對供應商，不核准', async () => {
  const { flow, gateway } = makeFlow(makeView(), { chainOpts: { readError: true } })
  await flow.begin()
  assert.equal(flow.getState().review.blockers[0].code, 'provider_unreadable')
  await flow.approve()
  assert.equal(gateway.calls.length, 0)
})

// ── 嚴格模式與圈存上限 ───────────────────────────────────────────────────────

test('嚴格模式：圈存上限固定等於單次價格，擁有者不能調高', async () => {
  const { flow, gateway } = makeFlow(makeView({ strict: true, pricePerCall: '1000000', suggestedCap: '5000000' }))
  await flow.begin()
  assert.equal(flow.setCap(BigInt(5000000)), false)
  assert.equal(flow.getState().review.cap.chosen, BigInt(1000000))
  await flow.approve()
  assert.equal(gateway.calls[0][1].maxCapAmount, '1000000')
})

test('非嚴格模式：擁有者可以調低上限，不能超過服務建議的上限，也不能低於單次價格；送出的就是選定的上限', async () => {
  const { flow, gateway, signer, service } = makeFlow(makeView({ strict: false, pricePerCall: '1000000', suggestedCap: '5000000' }))
  await flow.begin()
  assert.equal(flow.getState().review.cap.chosen, BigInt(5000000))
  assert.equal(flow.setCap(BigInt(5000001)), false)
  assert.equal(flow.setCap(BigInt(999999)), false)
  assert.equal(flow.setCap(BigInt(3000000)), true)
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(gateway.calls[0][1].maxCapAmount, '3000000')
  assert.equal(signer.requests[0].message.maxCap, BigInt(3000000))
  assert.equal(service.calls.find((c) => c[0] === 'deliver')[1].maxCap, '3000000')
})

test('prepare 前先查餘額：可動用餘額低於圈存上限就停止，不 prepare', async () => {
  const { flow, gateway } = makeFlow(makeView(), { gatewayOpts: { balance: BigInt(500_000) } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.failure.code, 'insufficient_balance')
  assert.equal(s.failure.step, 'balance')
  assert.equal(names(gateway.calls).length, 0)
})

// ── 輪詢到終態 ──────────────────────────────────────────────────────────────

test('輪詢：DONE 是 finished，結果摘要在 view.result', async () => {
  const { flow } = makeFlow(makeView(), { serviceOpts: { pollScript: ['EXECUTING', 'EXECUTING', 'DONE'] } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(s.view.status, 'DONE')
  assert.equal(s.view.result.httpStatus, 200)
  assert.equal(s.steps.find((x) => x.key === 'execute').state, 'done')
})

test('輪詢：FAILED 與 UNKNOWN 都是終態，附上伺服器的失敗碼；UNKNOWN 不會自動重送', async () => {
  for (const [status, code] of [['FAILED', 'price_changed'], ['UNKNOWN', 'unknown_in_flight']]) {
    const { flow, service } = makeFlow(makeView(), { serviceOpts: { pollScript: ['EXECUTING', status] } })
    await flow.begin()
    await flow.approve()
    const s = flow.getState()
    assert.equal(s.phase, 'finished')
    assert.equal(s.view.status, status)
    assert.equal(s.view.failure.code, code)
    assert.equal(s.steps.find((x) => x.key === 'execute').state, 'failed')
    assert.equal(service.calls.filter((c) => c[0] === 'deliver').length, 1)
  }
})

test('輪詢逾時不是失敗：標記 pollTimedOut，請求仍是 EXECUTING，不會重送', async () => {
  const { flow, service } = makeFlow(makeView(), { serviceOpts: { pollScript: ['EXECUTING'] }, pollTimeoutMs: 0 })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(s.pollTimedOut, true)
  assert.equal(s.view.status, 'EXECUTING')
  assert.equal(service.calls.filter((c) => c[0] === 'deliver').length, 1)
})

// ── 交付的重試與冪等 ─────────────────────────────────────────────────────────

const unavailable = () => new ApprovalApiError({ kind: 'http', status: 503, code: 'temporarily_unavailable', details: { retry: true } })

test('deliver 回 temporarily_unavailable：自動重試；之後成功', async () => {
  const { flow, service } = makeFlow(makeView(), { serviceOpts: { deliverErrors: [unavailable()] } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(service.calls.filter((c) => c[0] === 'deliver').length, 2)
})

test('deliver 一直暫時失敗：交給使用者重試；重試只重送交付，不重新簽名、不重新 prepare', async () => {
  const errors = Array.from({ length: 6 }, unavailable)
  const { flow, service, gateway, signer } = makeFlow(makeView(), { serviceOpts: { deliverErrors: errors } })
  await flow.begin()
  await flow.approve()
  let s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.step, 'deliver')
  assert.equal(s.failure.retryable, true)
  assert.equal(service.calls.filter((c) => c[0] === 'deliver').length, 3) // 第一次加兩次自動重試
  await flow.retry()
  s = flow.getState()
  assert.equal(s.phase, 'failed') // 仍然暫時失敗
  errors.length = 0
  await flow.retry()
  s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(gateway.calls.filter((c) => c[0] === 'prepare').length, 1)
  assert.equal(signer.requests.length, 2)
  assert.equal(service.calls.filter((c) => c[0] === 'markPrepared').length, 1)
})

test('deliver 重送時伺服器說已在執行（invalid_state EXECUTING）：視為已交付，直接輪詢，不當作失敗', async () => {
  const already = new ApprovalApiError({ kind: 'http', status: 409, code: 'invalid_state', details: { status: 'EXECUTING' } })
  const { flow } = makeFlow(makeView(), { serviceOpts: { deliverErrors: [already], pollScript: ['DONE'] } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
})

test('deliver 回 price_changed（不可重試）：失敗並顯示伺服器的錯誤碼，不再重送', async () => {
  const changed = new ApprovalApiError({ kind: 'http', status: 409, code: 'price_changed', details: { expected: '1000000', actual: '2000000' } })
  const { flow, service } = makeFlow(makeView(), { serviceOpts: { deliverErrors: [changed] } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.code, 'price_changed')
  assert.equal(s.failure.retryable, false)
  assert.equal(service.calls.filter((c) => c[0] === 'deliver').length, 1)
})

// ── 取消簽名 ────────────────────────────────────────────────────────────────

test('在錢包取消 LockAuthorization：不是錯誤，沒有簽發；重試用同一份 prepare 重簽，不會第二次 prepare', async () => {
  const { flow, gateway, signer, service } = makeFlow(makeView(), { signerOpts: { reject: (n) => n === 1 } })
  await flow.begin()
  await flow.approve()
  let s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.cancelled, true)
  assert.equal(s.failure.retryable, true)
  assert.equal(s.failure.step, 'sign_lock')
  assert.deepEqual(names(gateway.calls), ['prepare'])
  await flow.retry()
  s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.deepEqual(names(gateway.calls), ['prepare', 'issue'])
  assert.equal(service.calls.filter((c) => c[0] === 'markPrepared').length, 1)
  assert.equal(signer.requests.length, 3) // 取消的那次、重簽、SessionKey
})

test('取消 SessionKey 的簽名：憑證已簽發，重試只重簽 SessionKey；取消時就登出 Privy，重簽完成後再登出一次', async () => {
  const { flow, gateway, events } = makeFlow(makeView(), { signerOpts: { reject: (n) => n === 2 } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'sign_session')
  assert.equal(flow.getState().failure.needsSigner, true) // 重試還要向錢包取簽名：畫面要先確認錢包條件
  // 簽名請求過（第二個被取消）：流程停下來就登出 Privy，不等到最後一個簽名完成
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  await flow.retry()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(events.filter((e) => e === 'afterSigning').length, 2)
  assert.equal(events.filter((e) => e === 'getSigner').length, 2) // 登出後重試要重新向錢包取簽名者
  assert.deepEqual(names(gateway.calls), ['prepare', 'issue'])
})

test('afterSigning 之後的重試不再向錢包取簽名者（例如已登出 Privy）', async () => {
  const errors = [unavailable(), unavailable(), unavailable()]
  const { flow, events } = makeFlow(makeView(), { serviceOpts: { deliverErrors: errors } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'deliver')
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  errors.length = 0
  await flow.retry()
  assert.equal(flow.getState().phase, 'finished')
  assert.deepEqual(events, ['getSigner', 'afterSigning']) // 沒有第二次 getSigner
})

// ── 拒絕 ────────────────────────────────────────────────────────────────────

test('拒絕：呼叫 reject，狀態是 REJECTED；伺服器的警告原樣帶回', async () => {
  const { flow, service } = makeFlow(makeView(), { serviceOpts: { rejectWarning: 'credential stays locked' } })
  await flow.begin()
  await flow.reject()
  const s = flow.getState()
  assert.equal(s.view.status, 'REJECTED')
  assert.equal(s.phase, 'finished')
  assert.equal(s.warning, 'credential stays locked')
  assert.ok(names(service.calls).includes('reject'))
})

test('begin 失敗（鎖被另一個裝置持有）：顯示對應的說明，可以重新開始', async () => {
  setCurrentLang('zh-TW')
  const err = new ApprovalApiError({ kind: 'http', status: 409, code: 'locked_by_other_device', details: {} })
  const service = fakeService(makeView())
  let first = true
  const realLock = service.lock
  service.lock = async function (...a) {
    if (first) {
      first = false
      throw err
    }
    return realLock.apply(this, a)
  }
  const { flow } = makeFlow(makeView(), { service })
  await flow.begin()
  let s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.code, 'locked_by_other_device')
  assert.match(s.failure.message, /另一台裝置/)
  assert.equal(s.failure.retryable, false)
  await flow.retry() // 沒有 prepare 過，retry 等於重新開始
  assert.equal(flow.getState().phase, 'review')
})

// ── exact ───────────────────────────────────────────────────────────────────

function exactView(over = {}) {
  return makeView({ kind: 'exact', provider: null, payTo: PAY_TO, endpointUrl: 'https://api.provider.example/pay', endpointHost: 'api.provider.example', ...over })
}

test('exact：勾選收款方確認後，簽 TransferWithAuthorization（USDC 的 domain）並交付，輪詢到 DONE', async () => {
  const { flow, service, signer, events } = makeFlow(exactView())
  await flow.begin()
  assert.deepEqual(flow.getState().review.requiredAcks, ['payee'])
  flow.setAck('payee', true)
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(s.view.status, 'DONE')
  assert.deepEqual(names(service.calls).slice(0, 5), ['lock', 'reprobe', 'exactTypedData', 'exactSubmit', 'get'])
  assert.equal(signer.requests.length, 1)
  const typed = signer.requests[0]
  assert.equal(typed.primaryType, 'TransferWithAuthorization')
  assert.equal(typed.domain.verifyingContract, USDC)
  assert.equal(typed.message.from, owner.address)
  assert.equal(typed.message.to, PAY_TO)
  assert.equal(typed.message.value, BigInt(1000000))
  const submit = service.calls.find((c) => c[0] === 'exactSubmit')[1]
  assert.equal(submit.authorization.to, PAY_TO)
  assert.equal(submit.authorization.value, '1000000')
  assert.equal(submit.authorization.nonce, `0x${'ab'.repeat(32)}`)
  assert.ok(/^0x[0-9a-f]{130}$/i.test(submit.signature))
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
})

test('exact：收款地址無法獨立驗證：沒勾選確認就不能核准', async () => {
  const t = makeFlow(exactView())
  await t.flow.begin()
  assert.deepEqual(t.flow.getState().review.requiredAcks, ['payee'])
  assert.equal(t.flow.getState().review.payee.finding.code, 'payee_unverified')
  await t.flow.approve()
  assert.equal(t.flow.getState().failure.code, 'ack_required')
  assert.equal(t.signer.requests.length, 0)
  assert.ok(!names(t.service.calls).includes('exactTypedData'))
  t.flow.setAck('payee', true)
  await t.flow.approve()
  assert.equal(t.flow.getState().phase, 'finished')
})

test('exact：收款地址在白名單內：不需要勾選就能核准並簽名', async () => {
  const entry = wl({ value: PAY_TO, label: 'Shop' })
  const t = makeFlow(exactView(), { allowlist: [entry] })
  await t.flow.begin()
  const s = t.flow.getState()
  assert.deepEqual(s.review.requiredAcks, [])
  assert.equal(s.review.payee.finding.code, 'payee_allowlisted')
  assert.equal(s.review.payee.allowlisted, entry)
  await t.flow.approve()
  assert.equal(t.flow.getState().phase, 'finished')
  assert.equal(t.signer.requests.length, 1)
})

test('exact：目標主機在白名單內（網址項目）也免確認；連接埠不同的網址項目不符合，照舊要確認', async () => {
  const hit = makeFlow(exactView(), { allowlist: [wl({ kind: 'url', value: 'api.provider.example' })] })
  await hit.flow.begin()
  assert.deepEqual(hit.flow.getState().review.requiredAcks, [])

  const miss = makeFlow(exactView(), { allowlist: [wl({ kind: 'url', value: 'api.provider.example:8443' })] })
  await miss.flow.begin()
  assert.deepEqual(miss.flow.getState().review.requiredAcks, ['payee'])
  await miss.flow.approve()
  assert.equal(miss.flow.getState().failure.code, 'ack_required')
  assert.equal(miss.signer.requests.length, 0)
})

test('exact：409 requirements_changed 回到 review，顯示新舊條件，確認全部清掉，要重新確認才能簽', async () => {
  const NEW_PAYEE = getAddress('0x00000000000000000000000000000000000000e5')
  const changedView = exactView({ pricePerCall: '2000000', suggestedCap: '2000000', payTo: NEW_PAYEE, status: 'DEVICE_LOCKED' })
  const err = new ApprovalApiError({
    kind: 'http',
    status: 409,
    code: 'requirements_changed',
    details: {
      request: { ...changedView, createdAt: new Date(NOW_MS).toISOString(), expiresAt: new Date(NOW_MS + 600_000).toISOString(), secondsLeft: 600, lock: { deviceId: DEVICE, expiresAt: new Date(NOW_MS + 300_000).toISOString(), expired: false, heldByThisDevice: true }, completedAt: null },
      previous: { amount: '1000000', payTo: PAY_TO },
      current: { amount: '2000000', payTo: NEW_PAYEE },
    },
  })
  const { flow, signer, service } = makeFlow(exactView(), {
    serviceOpts: { typedDataErrors: [err], afterTypedDataError: (v) => ({ ...v, pricePerCall: '2000000', suggestedCap: '2000000', payTo: NEW_PAYEE, status: 'DEVICE_LOCKED' }) },
  })
  await flow.begin()
  flow.setAck('payee', true)
  await flow.approve()
  let s = flow.getState()
  assert.equal(s.phase, 'review')
  assert.equal(signer.requests.length, 0)
  assert.deepEqual(s.review.changes.price, { from: '1000000', to: '2000000' })
  assert.deepEqual(s.review.changes.payTo, { from: PAY_TO, to: NEW_PAYEE })
  assert.equal(s.review.hasChanges, true)
  // 收款方換了：舊的確認全部清掉，要重新確認
  assert.equal(s.review.payee.finding.code, 'payee_unverified')
  assert.deepEqual(s.review.requiredAcks, ['changes', 'payee'])
  assert.deepEqual(s.acks, { changes: false, provider: false, payee: false })
  assert.equal(s.view.pricePerCall, '2000000')

  // 沒重新確認就不能簽
  await flow.approve()
  assert.equal(flow.getState().failure.code, 'ack_required')
  assert.equal(signer.requests.length, 0)

  // 確認新條件之後：簽的是新的金額與新的收款方
  flow.setAck('changes', true)
  flow.setAck('payee', true)
  await flow.approve()
  s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(signer.requests[0].message.value, BigInt(2000000))
  assert.equal(signer.requests[0].message.to, NEW_PAYEE)
  assert.equal(names(service.calls).filter((n) => n === 'exactTypedData').length, 2)
})

for (const [label, message, code] of [
  ['付款人不是擁有者', { from: OTHER.address }, 'exact_from_mismatch'],
  ['收款人與確認的不同', { to: OTHER.address }, 'exact_to_mismatch'],
  ['金額與確認的不同', { value: '9000000' }, 'exact_value_mismatch'],
  ['授權有效期太長', { validBefore: String(NOW_SEC + 99999) }, 'exact_window_invalid'],
  ['授權已過期', { validBefore: String(NOW_SEC - 5) }, 'exact_window_invalid'],
]) {
  test(`exact：代理服務給的授權不符（${label}）：不簽名`, async () => {
    const message0 = { from: owner.address, to: PAY_TO, value: '1000000', validAfter: String(NOW_SEC - 60), validBefore: String(NOW_SEC + 300), nonce: `0x${'ab'.repeat(32)}` }
    const { flow, signer, service } = makeFlow(exactView(), { serviceOpts: { exactMessage: { ...message0, ...message } } })
    await beginAcked(flow)
    await flow.approve()
    const s = flow.getState()
    assert.equal(s.phase, 'failed')
    assert.equal(s.failure.code, code)
    assert.equal(signer.requests.length, 0)
    assert.ok(!names(service.calls).includes('exactSubmit'))
  })
}

test('exact：USDC domain 不是鏈上的（verifyingContract 或 DOMAIN_SEPARATOR 不符）：不簽名', async () => {
  const wrongContract = makeFlow(exactView(), { serviceOpts: { exactDomain: { ...USDC_DOMAIN, verifyingContract: OTHER.address } } })
  await beginAcked(wrongContract.flow)
  await wrongContract.flow.approve()
  assert.equal(wrongContract.flow.getState().failure.code, 'exact_domain_mismatch')
  assert.equal(wrongContract.signer.requests.length, 0)

  const wrongVersion = makeFlow(exactView(), { serviceOpts: { exactDomain: { ...USDC_DOMAIN, version: '1' } } })
  await beginAcked(wrongVersion.flow)
  await wrongVersion.flow.approve()
  assert.equal(wrongVersion.flow.getState().failure.code, 'exact_domain_mismatch')
  assert.equal(wrongVersion.signer.requests.length, 0)
})

test('exact：取消簽名後重試，用同一份授權重簽，只交付一次', async () => {
  const { flow, service, signer } = makeFlow(exactView(), { signerOpts: { reject: (n) => n === 1 } })
  await beginAcked(flow)
  await flow.approve()
  assert.equal(flow.getState().failure.cancelled, true)
  await flow.retry()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(names(service.calls).filter((n) => n === 'exactTypedData').length, 1)
  assert.equal(names(service.calls).filter((n) => n === 'exactSubmit').length, 1)
  assert.equal(signer.requests.length, 2)
})

test('checkExactTypedData：各項核對的邊界', () => {
  const base = {
    domain: USDC_DOMAIN,
    primaryType: 'TransferWithAuthorization',
    message: { from: owner.address, to: PAY_TO, value: '1000000', validAfter: String(NOW_SEC - 60), validBefore: String(NOW_SEC + 300), nonce: `0x${'ab'.repeat(32)}` },
  }
  const expect = { owner: owner.address, payTo: PAY_TO, amount: BigInt(1000000), chainId: CHAIN_ID, usdc: USDC, nowSec: NOW_SEC }
  const ok = checkExactTypedData(base, expect)
  assert.equal(ok.ok, true)
  assert.equal(ok.authorization.value, '1000000')
  assert.equal(ok.authorization.nonce, `0x${'ab'.repeat(32)}`)
  assert.deepEqual(checkExactTypedData({ ...base, primaryType: 'Permit' }, expect), { ok: false, code: 'wrong_type' })
  assert.deepEqual(checkExactTypedData({ ...base, domain: { ...USDC_DOMAIN, chainId: 1 } }, expect), { ok: false, code: 'domain_mismatch' })
  assert.deepEqual(checkExactTypedData({ ...base, message: { ...base.message, nonce: '0x12' } }, expect), { ok: false, code: 'malformed' })
  assert.deepEqual(checkExactTypedData({ ...base, message: { ...base.message, validAfter: String(NOW_SEC + 9999) } }, expect), { ok: false, code: 'window_invalid' })
  assert.deepEqual(checkExactTypedData(null, expect), { ok: false, code: 'malformed' })
})

// ── 接續與狀態 ──────────────────────────────────────────────────────────────

test('startAvailability：各狀態下這個瀏覽器能不能處理', () => {
  const at = (over) => startAvailability(makeView(over), NOW_MS)
  assert.deepEqual(at({ status: 'PENDING' }), { can: true })
  assert.deepEqual(at({ status: 'DEVICE_LOCKED', lock: ownerLock }), { can: true })
  assert.deepEqual(at({ status: 'DEVICE_LOCKED', lock: { ...ownerLock, heldByThisDevice: false } }), { can: false, reason: 'other_device' })
  assert.deepEqual(at({ status: 'DEVICE_LOCKED', lock: { ...ownerLock, heldByThisDevice: false, expired: true } }), { can: true }) // 逾時，可以換手
  assert.deepEqual(at({ status: 'PREPARED', lock: ownerLock }), { can: false, reason: 'stuck_prepared' })
  assert.deepEqual(at({ kind: 'exact', status: 'PREPARED', lock: ownerLock }), { can: true }) // exact 在授權期限內可接續
  assert.deepEqual(at({ status: 'CREDENTIAL_ISSUED', lock: ownerLock }), { can: false, reason: 'stuck_issued' })
  assert.deepEqual(at({ status: 'CREDENTIAL_ISSUED', lock: null }), { can: false, reason: 'other_device' })
  assert.deepEqual(at({ status: 'EXECUTING' }), { can: false, reason: 'executing' })
  for (const status of ['DONE', 'FAILED', 'UNKNOWN', 'EXPIRED', 'REJECTED']) assert.deepEqual(at({ status }), { can: false, reason: 'terminal' })
  assert.deepEqual(at({ status: 'PENDING', secondsLeft: 0 }), { can: false, reason: 'expired' })
})

test('secondsRemaining：以取得檢視當下的剩餘秒數推算，不會是負數', () => {
  const view = makeView({ secondsLeft: 100, fetchedAtMs: NOW_MS })
  assert.equal(secondsRemaining(view, NOW_MS), 100)
  assert.equal(secondsRemaining(view, NOW_MS + 30_500), 70)
  assert.equal(secondsRemaining(view, NOW_MS + 999_000), 0)
})

test('watch：回到頁面時請求還在執行，接著輪詢到終態', async () => {
  const { flow } = makeFlow(makeView({ status: 'EXECUTING' }), { serviceOpts: { pollScript: ['EXECUTING', 'FAILED'] } })
  await flow.watch()
  const s = flow.getState()
  assert.equal(s.phase, 'finished')
  assert.equal(s.view.status, 'FAILED')
})

test('Gateway 暫時錯誤（503）是可重試的失敗；Gateway 的簽發錯誤（餘額不足 40012）不可重試', async () => {
  const temp = new ApiError({ kind: 'http', status: 503, code: 50302 })
  const gw = fakeGateway()
  gw.prepare = async () => {
    throw temp
  }
  const t1 = makeFlow(makeView(), { gateway: gw })
  await t1.flow.begin()
  await t1.flow.approve()
  assert.equal(t1.flow.getState().failure.retryable, true)

  const gw2 = fakeGateway()
  gw2.issue = async () => {
    throw new ApiError({ kind: 'http', status: 402, code: 40012 })
  }
  const t2 = makeFlow(makeView(), { gateway: gw2 })
  await t2.flow.begin()
  await t2.flow.approve()
  assert.equal(t2.flow.getState().failure.retryable, false)
  assert.equal(t2.flow.getState().failure.step, 'issue')
})

// ── 簽名內容只取核准時的快照（審查發現 1）─────────────────────────────────────

const DRIFT_PRICE = '9000000'

test('快照：prepare 之後代理服務回傳的檢視被改（供應商與價格）：不簽名、不重試，而且取消後重試也不會簽到沒看過的內容', async () => {
  const service = fakeService(makeView())
  const realMark = service.markPrepared
  service.markPrepared = async function (...a) {
    const v = await realMark.apply(this, a)
    return { ...v, provider: OTHER.address, pricePerCall: DRIFT_PRICE, suggestedCap: DRIFT_PRICE }
  }
  // 第一個簽名取消：若流程沿用被改過的檢視，重試就會簽到別的供應商
  const { flow, signer, gateway } = makeFlow(makeView(), { service, signerOpts: { reject: (n) => n === 1 } })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.code, 'view_changed')
  assert.equal(s.failure.retryable, false)
  await flow.retry()
  assert.equal(flow.getState().phase, 'failed')
  assert.equal(signer.requests.length, 0)
  assert.ok(!names(gateway.calls).includes('issue'))
})

test('快照：取消簽名之後檢視被改成別的供應商與價格，重試簽的仍是核准時的供應商與金額（不讀被改過的檢視）', async () => {
  const service = fakeService(makeView())
  let drifted = false
  const realGet = service.get
  service.get = async function (...a) {
    const v = await realGet.apply(this, a)
    return drifted ? { ...v, provider: OTHER.address, pricePerCall: DRIFT_PRICE, suggestedCap: DRIFT_PRICE } : v
  }
  const { flow, signer, gateway } = makeFlow(makeView(), { service, signerOpts: { reject: (n) => n === 1 } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.cancelled, true)
  drifted = true
  await flow.watch() // 頁面重新整理檢視：現在 state.view 是被改過的內容
  assert.equal(flow.getState().view.provider, OTHER.address)
  await flow.retry()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(signer.requests.length, 3)
  for (const r of signer.requests.filter((x) => x.primaryType === 'LockAuthorization')) {
    assert.equal(r.message.provider, PROVIDER)
    assert.equal(r.message.maxCap, BigInt(1000000))
  }
  assert.equal(gateway.calls.filter((c) => c[0] === 'prepare').length, 1)
  assert.equal(gateway.calls[0][1].providerAddress, PROVIDER)
})

test('快照：簽名前（續期鎖定）回傳的檢視換了供應商：回到 review，列出變更並清掉確認，沒有 prepare、沒有簽名', async () => {
  const service = fakeService(makeView())
  let locks = 0
  const realLock = service.lock
  service.lock = async function (...a) {
    const v = await realLock.apply(this, a)
    locks++
    return locks >= 2 ? { ...v, provider: OTHER.address } : v
  }
  const { flow, signer, gateway } = makeFlow(makeView(), { service })
  await flow.begin()
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'review')
  assert.deepEqual(s.review.changes.provider, { from: PROVIDER, to: OTHER.address })
  assert.equal(s.review.hasChanges, true)
  assert.ok(s.review.requiredAcks.includes('changes'))
  assert.deepEqual(s.acks, { changes: false, provider: false, payee: false })
  assert.equal(s.review.subject.provider, OTHER.address)
  assert.equal(signer.requests.length, 0)
  assert.equal(gateway.calls.length, 0)
  // 沒有重新確認就不能核准
  await flow.approve()
  assert.equal(flow.getState().failure.code, 'ack_required')
  assert.equal(signer.requests.length, 0)
})

test('快照（exact）：取消簽名、授權快過期、檢視被改成別的收款地址之後重試：不簽給沒看過的收款地址，回到 review', async () => {
  const service = fakeService(exactView())
  let drifted = false
  const realTyped = service.exactTypedData
  const realGet = service.get
  service.exactTypedData = async function (...a) {
    const r = await realTyped.apply(this, a)
    if (!drifted) return r
    const to = OTHER.address
    return { ...r, view: { ...r.view, payTo: to }, payTo: to, typedData: { ...r.typedData, message: { ...r.typedData.message, to } } }
  }
  service.get = async function (...a) {
    const v = await realGet.apply(this, a)
    return drifted ? { ...v, payTo: OTHER.address } : v
  }
  const { flow, signer, clock } = makeFlow(exactView(), { service, signerOpts: { reject: (n) => n === 1 } })
  await beginAcked(flow)
  await flow.approve()
  assert.equal(flow.getState().failure.cancelled, true)
  assert.equal(signer.requests.length, 1)
  assert.equal(signer.requests[0].message.to, PAY_TO)
  drifted = true
  clock.t += 290_000 // 授權快過期：下一次重試要重新取得
  await flow.watch()
  assert.equal(flow.getState().view.payTo, OTHER.address)
  await flow.retry() // 授權過期 → 重置，可重試
  assert.equal(flow.getState().failure.code, 'exact_window_invalid')
  await flow.retry() // 重新取得：代理服務給的是別的收款地址
  const s = flow.getState()
  assert.equal(s.phase, 'review')
  assert.equal(signer.requests.length, 1) // 沒有第二次簽名
  assert.equal(s.review.changes.payTo.to, OTHER.address)
  assert.deepEqual(s.acks, { changes: false, provider: false, payee: false })
})

// ── 簽名請求過之後流程停下來都要登出 Privy（審查發現 2）──────────────────────────

test('登出 Privy：簽了 LockAuthorization 之後簽發失敗（不可重試），也要登出', async () => {
  const gw = fakeGateway()
  gw.issue = async () => {
    throw new ApiError({ kind: 'http', status: 402, code: 40012 })
  }
  const { flow, events } = makeFlow(makeView(), { gateway: gw })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'issue')
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
})

test('登出 Privy：還沒請錢包簽過名就失敗（prepare 的授權不符）：不需要登出', async () => {
  const { flow, events } = makeFlow(makeView(), { gatewayOpts: { prepare: (la) => ({ ...la, maxCap: '2000000' }) } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().phase, 'failed')
  assert.deepEqual(events, [])
})

test('登出 Privy：憑證所剩有效期太短（credential_expiring）停在 SessionKey 之前，也要登出', async () => {
  const signer = fakeSigner()
  const origSign = signer.signTypedData.bind(signer)
  let clockRef
  signer.signTypedData = async (typed) => {
    const out = await origSign(typed)
    // 簽完 LockAuthorization 之後把時鐘撥到憑證快到期
    if (typed.primaryType === 'LockAuthorization') clockRef.t += 1_150_000
    return out
  }
  const t = makeFlow(makeView(), { signer })
  clockRef = t.clock
  await t.flow.begin()
  await t.flow.approve()
  assert.equal(t.flow.getState().failure.code, 'credential_expiring')
  assert.deepEqual(t.events, ['getSigner', 'afterSigning'])
})

test('登出 Privy：exact 取消簽名也登出；重簽成功後再登出一次', async () => {
  const { flow, events } = makeFlow(exactView(), { signerOpts: { reject: (n) => n === 1 } })
  await beginAcked(flow)
  await flow.approve()
  assert.equal(flow.getState().failure.cancelled, true)
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  await flow.retry()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(events.filter((e) => e === 'afterSigning').length, 2)
})

test('離開頁面（dispose）：簽名進行中卸載，流程在下一個檢查點停下、不再送出之後的任何請求，並登出 Privy', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const signer = fakeSigner()
  const origSign = signer.signTypedData.bind(signer)
  signer.signTypedData = async (typed) => {
    await gate
    return origSign(typed)
  }
  const { flow, gateway, service, events, logoutContinues } = makeFlow(makeView(), { signer })
  await flow.begin()
  const running = flow.approve()
  // 等到簽名請求送出（prepare 與 markPrepared 都做完了）
  for (let i = 0; i < 100 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 1))
  flow.dispose()
  release()
  await running
  assert.deepEqual(names(gateway.calls), ['prepare'])
  assert.ok(!names(service.calls).includes('deliver'))
  assert.ok(!names(service.calls).includes('issueSessionKey'))
  assert.equal(events.filter((e) => e === 'afterSigning').length, 1)
  assert.deepEqual(logoutContinues, [false], '離開頁面：流程不繼續，不保留代理服務的登入')
  assert.notEqual(flow.getState().phase, 'finished')
})

test('離開頁面（dispose）：StrictMode 的卸載後立刻掛載（attach）不會中斷流程', async () => {
  const { flow } = makeFlow(makeView())
  flow.dispose()
  flow.attach()
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
})

// ── 重新開始（審查發現 4）─────────────────────────────────────────────────────

test('餘額不足（不可重試）：「重新開始」回到 review，補足餘額後可以核准', async () => {
  const gateway = fakeGateway({ balance: BigInt(500_000) })
  const { flow, signer } = makeFlow(makeView(), { gateway })
  await flow.begin()
  await flow.approve()
  let s = flow.getState()
  assert.equal(s.failure.code, 'insufficient_balance')
  assert.equal(s.failure.retryable, false)
  assert.equal(s.failure.step, 'balance')
  gateway.availableBalance = async () => BigInt(10_000_000)
  await flow.retry()
  s = flow.getState()
  assert.equal(s.phase, 'review')
  assert.equal(s.failure, null)
  assert.equal(s.review.balance, BigInt(10_000_000))
  assert.deepEqual(s.acks, { changes: false, provider: false, payee: false })
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.equal(signer.requests.length, 2)
})

test('另一個裝置鎖住（續期鎖定時回 locked_by_other_device，記為 balance 步驟）：「重新開始」回到 review', async () => {
  const service = fakeService(makeView())
  const realLock = service.lock
  let n = 0
  service.lock = async function (...a) {
    n++
    if (n === 2) throw new ApprovalApiError({ kind: 'http', status: 409, code: 'locked_by_other_device', details: {} })
    return realLock.apply(this, a)
  }
  const { flow, gateway } = makeFlow(makeView(), { service })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'balance')
  assert.equal(flow.getState().failure.retryable, false)
  await flow.retry()
  assert.equal(flow.getState().phase, 'review')
  assert.equal(gateway.calls.length, 0)
})

test('不可重試且已經 prepare 之後的失敗：retry 不做任何事（不能重新開始）', async () => {
  const { flow, gateway } = makeFlow(makeView(), { gatewayOpts: { prepare: (la) => ({ ...la, maxCap: '2000000' }) } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'prepare')
  await flow.retry()
  assert.equal(flow.getState().phase, 'failed')
  assert.equal(gateway.calls.filter((c) => c[0] === 'prepare').length, 1)
})

// ── 圈存上限的輸入、exact 的時間參考（審查發現 6、8）──────────────────────────────

test('parseCapInput：不是合法金額、低於單價、高於建議上限、嚴格模式不等於單價都不接受', () => {
  const loose = capRange(makeView({ strict: false, pricePerCall: '1000000', suggestedCap: '5000000' }))
  assert.deepEqual(parseCapInput(loose, '3'), { ok: true, cap: BigInt(3000000) })
  assert.deepEqual(parseCapInput(loose, '3.000001'), { ok: true, cap: BigInt(3000001) })
  assert.deepEqual(parseCapInput(loose, ''), { ok: false, code: 'invalid_amount' })
  assert.deepEqual(parseCapInput(loose, 'abc'), { ok: false, code: 'invalid_amount' })
  assert.deepEqual(parseCapInput(loose, '1.0000001'), { ok: false, code: 'invalid_amount' })
  assert.deepEqual(parseCapInput(loose, '0.5'), { ok: false, code: 'below_price' })
  assert.deepEqual(parseCapInput(loose, '6'), { ok: false, code: 'above_limit' })
  const strict = capRange(makeView({ strict: true, pricePerCall: '1000000', suggestedCap: '5000000' }))
  assert.deepEqual(parseCapInput(strict, '1'), { ok: true, cap: BigInt(1000000) })
  assert.deepEqual(parseCapInput(strict, '2'), { ok: false, code: 'strict_fixed' })
})

test('exact：授權的有效期以 Gateway 的時鐘為準，不是這台電腦的（電腦時鐘慢 3 小時也不會簽下對 Gateway 而言已過期的授權）', async () => {
  const gateway = fakeGateway()
  gateway.serverNowSec = async () => NOW_SEC + 3 * 3600
  const { flow, signer, service } = makeFlow(exactView(), { gateway })
  await beginAcked(flow)
  await flow.approve()
  const s = flow.getState()
  assert.equal(s.phase, 'failed')
  assert.equal(s.failure.code, 'exact_window_invalid')
  assert.equal(signer.requests.length, 0)
  assert.ok(!names(service.calls).includes('exactSubmit'))
  assert.equal(s.serverOffsetMs, 3 * 3600 * 1000)
})

test('exact：Gateway 的時間讀不到就退回本機時鐘，仍可簽名', async () => {
  const gateway = fakeGateway()
  gateway.serverNowSec = async () => {
    throw new Error('gateway down')
  }
  const { flow } = makeFlow(exactView(), { gateway })
  await beginAcked(flow)
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
})

// ── 登出 Privy 的時機（2026-12-03 手機實測：簽完就登出，交付時代理服務的登入已被結束，一張憑證要登入三次）──

test('settle402：afterSigning（登出 Privy）在交付給代理服務之後才呼叫，不在簽完、交付之前', async () => {
  const { flow, events, callsAtLogout, logoutContinues } = makeFlow(makeView())
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  assert.deepEqual(logoutContinues, [true], '交付後還要輪詢：flowContinues=true')
  assert.equal(callsAtLogout.length, 1)
  assert.ok(callsAtLogout[0].includes('issueSessionKey'))
  assert.ok(callsAtLogout[0].includes('deliver'), `登出時已交付：${callsAtLogout[0].join(',')}`)
})

test('exact：afterSigning 在送出授權之後才呼叫', async () => {
  const { flow, events, callsAtLogout, logoutContinues } = makeFlow(exactView())
  await flow.begin()
  flow.setAck('payee', true)
  await flow.approve()
  assert.equal(flow.getState().phase, 'finished')
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  assert.deepEqual(logoutContinues, [true])
  assert.ok(callsAtLogout[0].includes('exactSubmit'), `登出時已送出：${callsAtLogout[0].join(',')}`)
})

test('交付失敗：流程停下來時仍會登出 Privy（不因為還沒交付就讓它留在已登入）', async () => {
  const errors = [unavailable(), unavailable(), unavailable()]
  const { flow, events, callsAtLogout, logoutContinues } = makeFlow(makeView(), { serviceOpts: { deliverErrors: errors } })
  await flow.begin()
  await flow.approve()
  assert.equal(flow.getState().failure.step, 'deliver')
  assert.deepEqual(events, ['getSigner', 'afterSigning'])
  assert.deepEqual(logoutContinues, [false], '流程已停下：不保留代理服務的登入')
  assert.ok(callsAtLogout[0].includes('deliver'), '已嘗試交付，失敗後才登出')
})
