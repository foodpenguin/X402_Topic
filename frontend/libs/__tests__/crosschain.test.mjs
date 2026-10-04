import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  parseCrossChainConfig,
  parseCrossChainDeposit,
  parseCrossChainQuote,
  fetchCrossChainQuote,
  registerCrossChainDeposit,
} from '../api/crosschain.ts'
import {
  addressToBytes32,
  bpsOf,
  canSelfSettle,
  computeIntentId,
  crossChainConfigProblems,
  depositSteps,
  encodeHookData,
  isTerminalPhase,
  parseUsdcInput,
  randomSalt,
} from '../crosschain/index.ts'
import { fetchCircleProof } from '../crosschain/proof.ts'

const USER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const SOLVER = '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707'
const TOKEN = '0x1234567890abcdef1234567890abcdef12345678'
const TX = '0x' + 'ab'.repeat(32)
const ID = '3b1f6c2e-8a1d-4c57-9d0e-2f6a5b7c8d9e'

test('parseUsdcInput：十進位字串轉最小單位，不經過浮點數', () => {
  assert.equal(parseUsdcInput('10'), 10_000000n)
  assert.equal(parseUsdcInput('0.5'), 500000n)
  assert.equal(parseUsdcInput(' 1.234567 '), 1_234567n)
  assert.equal(parseUsdcInput('1.'), 1_000000n)
  assert.equal(parseUsdcInput('0.1'), 100000n) // 0.1 在浮點數下不精確
  assert.equal(parseUsdcInput('123456789012345.000001'), 123456789012345_000001n)
  for (const bad of ['', '-1', '1e3', '1.2345678', '.5', 'abc', '1,000', '0x10', '1 2']) {
    assert.equal(parseUsdcInput(bad), null, bad)
  }
})

test('hookData：abi.encode(address, bytes32) 共 64 bytes；拒絕零地址與格式錯誤', () => {
  const salt = '0x' + '11'.repeat(32)
  const hook = encodeHookData(USER, salt)
  assert.equal(hook.length, 2 + 128)
  assert.equal(hook, `0x${'0'.repeat(24)}${USER.slice(2).toLowerCase()}${'11'.repeat(32)}`)
  assert.equal(addressToBytes32(SOLVER), `0x${'0'.repeat(24)}${SOLVER.slice(2).toLowerCase()}`)
  assert.throws(() => encodeHookData('0x' + '0'.repeat(40), salt))
  assert.throws(() => encodeHookData('0x1234', salt))
  assert.throws(() => encodeHookData(USER, '0x1234'))
})

test('randomSalt：32 bytes，每次不同', () => {
  const a = randomSalt()
  const b = randomSalt()
  assert.match(a, /^0x[0-9a-f]{64}$/)
  assert.notEqual(a, b)
})

test('computeIntentId：與合約 Solver.computeIntentId 的結果一致', () => {
  // 期望值由後端的 cctp.computeIntentId 算出；該實作在 Backend/test/integration/x01-crosschain.test.js
  // 與鏈上的 Solver.computeIntentId 比對過。三個實作（合約、後端、前端）必須得到相同的值。
  const id = computeIntentId({
    chainId: 31337,
    solver: SOLVER,
    sourceDomain: 0,
    depositor: USER,
    beneficiary: USER,
    amount: 100_000000n,
    maxFee: 0n,
    salt: '0x' + '22'.repeat(32),
  })
  assert.equal(id, '0x708185fe8b6e665c991e46d42a3bb34f1c1bb321c3242017e6c9f49fdc1d4f15')
  // 任何欄位不同，intentId 就不同
  const other = computeIntentId({
    chainId: 31337,
    solver: SOLVER,
    sourceDomain: 0,
    depositor: USER,
    beneficiary: SOLVER,
    amount: 100_000000n,
    maxFee: 0n,
    salt: '0x' + '22'.repeat(32),
  })
  assert.notEqual(id, other)
})

test('bpsOf：無條件捨去（與合約相同）', () => {
  assert.equal(bpsOf(100_000000n, 10), 100000n)
  assert.equal(bpsOf(999n, 10), 0n)
  assert.equal(bpsOf(1_000001n, 20), 2000n)
})

const depositBody = (over = {}) => ({
  id: ID,
  phase: 'SOURCE_PENDING',
  path: null,
  depositor: USER,
  beneficiary: USER,
  amount: '100000000',
  maxFee: '0',
  minFinalityThreshold: 2000,
  intentId: '0x' + '33'.repeat(32),
  source: { chainId: 11155111, domain: 0, txHash: TX, logIndex: 3, blockNumber: 100, timestamp: 1790000000, confirmations: 1, requiredConfirmations: 2 },
  fronting: { eligible: true, ineligibleReason: null, skipReason: null, fronted: false, solver: null, txHash: null, at: null },
  attestation: { ready: false, at: null, cctpNonce: null, message: null, attestation: null },
  settlement: { received: false, outcome: null, txHash: null, at: null },
  credit: { userAmount: null, platformFee: null, solverSpread: null, cctpFee: null, txHash: null, onChain: false, ledgerApplied: false },
  lastError: null,
  createdAt: 1790000000,
  updatedAt: 1790000001,
  ...over,
})

test('parseCrossChainDeposit：金額必須是字串；不認得的 phase 不會被當成完成', () => {
  const d = parseCrossChainDeposit(depositBody())
  assert.equal(d.phase, 'SOURCE_PENDING')
  assert.equal(d.amount, '100000000')
  assert.equal(d.credit.userAmount, null)

  assert.equal(parseCrossChainDeposit(depositBody({ phase: 'SOMETHING_NEW' })).phase, 'UNKNOWN')
  assert.equal(isTerminalPhase('UNKNOWN'), false)
  assert.throws(() => parseCrossChainDeposit(depositBody({ amount: 100000000 })), /格式不符/)
  assert.throws(() => parseCrossChainDeposit(depositBody({ beneficiary: 'nope' })), /格式不符/)
  assert.throws(() => parseCrossChainDeposit(depositBody({ id: 'x' })), /格式不符/)
  assert.throws(
    () => parseCrossChainDeposit(depositBody({ credit: { ...depositBody().credit, userAmount: 99.5 } })),
    /格式不符/
  )
  // 布林欄位缺漏時一律視為 false，不會誤報已入帳
  const partial = parseCrossChainDeposit(depositBody({ credit: {}, settlement: {} }))
  assert.equal(partial.credit.onChain, false)
  assert.equal(partial.credit.ledgerApplied, false)
  assert.equal(partial.settlement.received, false)
})

test('depositSteps：四個階段分開；鏈上入帳不等於帳本已反映', () => {
  const states = (over) => depositSteps(parseCrossChainDeposit(depositBody(over))).map((s) => `${s.key}:${s.state}`)
  assert.deepEqual(states(), ['source:active', 'vault:pending', 'ledger:pending'])
  assert.deepEqual(states({ phase: 'SOURCE_CONFIRMED' }), ['source:done', 'vault:active', 'ledger:pending'])

  const fronted = { fronting: { ...depositBody().fronting, fronted: true }, path: 'SOLVER' }
  const onChain = { ...depositBody().credit, onChain: true, userAmount: '99700000' }
  assert.deepEqual(states({ phase: 'CREDITED_ON_CHAIN', ...fronted, credit: onChain }), [
    'source:done',
    'vault:done',
    'ledger:active',
    'reimburse:active',
  ])
  assert.deepEqual(states({ phase: 'CREDITED', ...fronted, credit: { ...onChain, ledgerApplied: true } }), [
    'source:done',
    'vault:done',
    'ledger:done',
    'reimburse:active',
  ])
  assert.deepEqual(
    states({
      phase: 'COMPLETED',
      ...fronted,
      credit: { ...onChain, ledgerApplied: true },
      settlement: { received: true, outcome: 'REIMBURSED', txHash: TX, at: 1 },
    }),
    ['source:done', 'vault:done', 'ledger:done', 'reimburse:done']
  )
  // 未經墊付：沒有「Solver 取回資金」這一步
  assert.deepEqual(
    states({
      phase: 'COMPLETED',
      path: 'DIRECT',
      credit: { ...onChain, ledgerApplied: true },
      settlement: { received: true, outcome: 'DIRECT', txHash: TX, at: 1 },
    }),
    ['source:done', 'vault:done', 'ledger:done']
  )
  assert.deepEqual(states({ phase: 'REORGED' }), ['source:failed', 'vault:pending', 'ledger:pending'])
  assert.equal(isTerminalPhase('COMPLETED'), true)
  assert.equal(isTerminalPhase('CREDITED'), false)
  // 來源鏈重組後交易可能重新被納入：REORGED 仍要繼續輪詢
  assert.equal(isTerminalPhase('REORGED'), false)
})

test('canSelfSettle：訊息尚未被接收且入金沒有失效時可以（不依賴 Gateway 回報的確認數）', () => {
  const can = (over) => canSelfSettle(parseCrossChainDeposit(depositBody(over)))
  assert.equal(can(), true)
  assert.equal(can({ phase: 'SOURCE_CONFIRMED' }), true)
  assert.equal(can({ phase: 'REORGED' }), false)
  assert.equal(can({ phase: 'SOMETHING_NEW' }), false)
  assert.equal(can({ phase: 'CREDITED' }), true)
  assert.equal(can({ phase: 'CREDITED', settlement: { received: true, outcome: null, txHash: null, at: null } }), false)
  assert.equal(can({ phase: 'COMPLETED' }), false)
  assert.equal(can({ phase: 'UNSUPPORTED' }), false)
})

test('parseCrossChainConfig／Quote：未啟用、費率未知與格式錯誤', () => {
  assert.deepEqual(parseCrossChainConfig({ enabled: false }), { enabled: false })
  const cfg = parseCrossChainConfig({
    enabled: true,
    destination: { chainId: 84532, domain: 6, solver: SOLVER, vault: TOKEN, usdc: TOKEN, messageTransmitter: TOKEN, tokenMessenger: TOKEN },
    sources: [{ chainId: 11155111, name: 'Ethereum Sepolia', domain: 0, usdc: TOKEN, tokenMessenger: TOKEN, confirmations: 2, explorerUrl: 'https://sepolia.etherscan.io' }],
    fees: { platformFeeBps: null, solverSpreadBps: 20, cctpFastFeeBps: 1.3, cctpStandardFeeBps: 0, cctpFeeSource: 'fallback' },
    solver: { available: false, reason: 'INSUFFICIENT_LIQUIDITY', address: SOLVER, liquidity: '0', minAmount: '100000', maxAmount: '100000000' },
    attestationApi: 'https://iris-api-sandbox.circle.com',
    mockCctp: false,
  })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.fees.platformFeeBps, null, 'unknown stays null, not 0')
  assert.equal(cfg.fees.cctpFastFeeBps, 1.3)
  assert.equal(cfg.solver.available, false)
  assert.throws(() => parseCrossChainConfig({ enabled: true, destination: { chainId: 1, domain: 6, solver: 'x' }, sources: [] }), /格式不符/)

  const quote = parseCrossChainQuote({
    amount: '50000000',
    mode: 'solver',
    minFinalityThreshold: 2000,
    maxFee: '0',
    fronted: { available: true, reason: null, userAmount: '49850000', platformFee: '50000', solverSpread: '100000', estimatedSeconds: 44 },
    direct: { userAmount: '49950000', platformFee: '50000', cctpMaxFee: '0', estimatedSeconds: 1170 },
  })
  assert.equal(quote.fronted.userAmount, '49850000')
  assert.throws(() => parseCrossChainQuote({ amount: '1', mode: 'other', minFinalityThreshold: 1, maxFee: '0', fronted: {}, direct: {} }), /格式不符/)
})

test('端點：格式錯誤的參數不送出請求；登記只送出交易雜湊與來源鏈', async () => {
  let called = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    called++
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ found: true, data: [depositBody()] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  await assert.rejects(fetchCrossChainQuote('0', 'solver', { baseUrl: 'http://x/v1', fetchImpl }), /金額格式錯誤/)
  await assert.rejects(registerCrossChainDeposit(11155111, '0x1234', { baseUrl: 'http://x/v1', fetchImpl }), /交易雜湊格式錯誤/)
  assert.equal(called, 0)

  const result = await registerCrossChainDeposit(11155111, TX, { baseUrl: 'http://x/v1', fetchImpl })
  assert.equal(result.found, true)
  assert.equal(result.deposits[0].id, ID)
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), { sourceChainId: 11155111, txHash: TX })
  assert.equal(calls[0].url, 'http://x/v1/crosschain/deposits')
})

test('fetchCircleProof：只取已完成且鑄給 Solver 合約的訊息；尚未完成回 null；服務錯誤時拋出', async () => {
  const solver32 = addressToBytes32(SOLVER)
  const messageFor = (recipient32) => '0x' + '00'.repeat(148 + 36) + recipient32.slice(2) + '00'.repeat(200)
  const respond = (status, body) => async () => new Response(JSON.stringify(body), { status })
  const args = { attestationApi: 'https://iris.example/', sourceDomain: 0, txHash: TX, mintRecipient: solver32 }

  assert.equal(await fetchCircleProof({ ...args, fetchImpl: respond(404, { code: 404 }) }), null)
  assert.equal(
    await fetchCircleProof({ ...args, fetchImpl: respond(200, { messages: [{ message: '0x', attestation: 'PENDING', status: 'pending_confirmations' }] }) }),
    null
  )
  // 鑄給別人的訊息不取
  assert.equal(
    await fetchCircleProof({
      ...args,
      fetchImpl: respond(200, { messages: [{ message: messageFor(addressToBytes32(USER)), attestation: '0xabcd', status: 'complete' }] }),
    }),
    null
  )
  const ok = await fetchCircleProof({
    ...args,
    fetchImpl: respond(200, { messages: [{ message: messageFor(solver32), attestation: '0xabcd', status: 'complete' }] }),
  })
  assert.equal(ok.attestation, '0xabcd')
  await assert.rejects(fetchCircleProof({ ...args, fetchImpl: respond(503, {}) }), /HTTP 503/)
  await assert.rejects(fetchCircleProof({ ...args, txHash: '0x12', fetchImpl: respond(200, {}) }), /交易雜湊格式錯誤/)
})

test('crossChainConfigProblems：Gateway 回報的位址必須與前端固定的 Circle 位址及目前的部署一致', () => {
  const VAULT_ADDR = '0x91d08EDafCA09bE0a970eFa2de3F3BED71cf6500'
  const TM = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA'
  const good = () => ({
    enabled: true,
    destination: { chainId: 84532, domain: 6, solver: SOLVER, vault: VAULT_ADDR, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
    sources: [
      { chainId: 11155111, name: 'Ethereum Sepolia', domain: 0, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', tokenMessenger: TM, confirmations: 2, explorerUrl: null },
    ],
    fees: { platformFeeBps: 10, solverSpreadBps: 20, cctpFastFeeBps: 1, cctpStandardFeeBps: 0, cctpFeeSource: 'circle' },
    solver: { available: true, reason: null, address: SOLVER, liquidity: '1', minAmount: '1', maxAmount: '1' },
    attestationApi: null,
    mockCctp: false,
  })
  const scope = { chainId: 84532, vault: VAULT_ADDR.toLowerCase() }
  assert.deepEqual(crossChainConfigProblems(good(), scope), [])

  // 被換掉的 TokenMessenger（使用者會對它 approve）或 USDC
  const evilMessenger = good()
  evilMessenger.sources[0].tokenMessenger = TOKEN
  assert.equal(crossChainConfigProblems(evilMessenger, scope).length, 1)
  const evilToken = good()
  evilToken.sources[0].usdc = TOKEN
  assert.equal(crossChainConfigProblems(evilToken, scope).length, 1)
  const wrongDomain = good()
  wrongDomain.sources[0].domain = 3
  assert.equal(crossChainConfigProblems(wrongDomain, scope).length, 1)

  // 設定屬於另一個部署
  assert.equal(crossChainConfigProblems(good(), { chainId: 84532, vault: TOKEN }).length, 1)
  assert.equal(crossChainConfigProblems(good(), { chainId: 8453, vault: VAULT_ADDR }).length, 1)

  // 前端不認得的公開鏈：無法核對就不放行
  const unknown = good()
  unknown.sources[0].chainId = 421614
  assert.equal(crossChainConfigProblems(unknown, scope).length, 1)

  // 本機測試鏈（每次重新部署的模擬合約）沒有固定位址，不比對
  const local = good()
  local.destination = { chainId: 31337, domain: 6, solver: SOLVER, vault: VAULT_ADDR, usdc: TOKEN }
  local.sources[0] = { ...local.sources[0], chainId: 31338, usdc: TOKEN, tokenMessenger: TOKEN }
  assert.deepEqual(crossChainConfigProblems(local, { chainId: 31337, vault: VAULT_ADDR }), [])
})
