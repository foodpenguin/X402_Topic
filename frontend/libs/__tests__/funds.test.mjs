import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  parseDisputeDetail,
  parseDisputeList,
  parseEvidencePage,
  parseExitList,
  parseGaslessConfig,
  parseRelayRequest,
  parseSettlementView,
  parseWithdrawProof,
  parseZapConfig,
  parseZapQuote,
} from '../api/funds.ts'
import { parseMeta, sourceFeatureEnabled } from '../api/validate.ts'

const USER = '0x1111111111111111111111111111111111111111'
const PROV = '0x2222222222222222222222222222222222222222'
const VAULT = '0x3333333333333333333333333333333333333333'
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const SIG = '0x' + 'ab'.repeat(65)
const page = { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 }

// 樣本依 Backend/src/api/services/withdrawService.js 的 _proofResponse
const proof = (over = {}) => ({
  withdrawalId: 'w-1',
  account: USER,
  role: 'user',
  amount: '2500000',
  token: USDC,
  nonce: 3,
  deadline: 1_760_003_600,
  signature: SIG,
  vault: VAULT,
  chainId: 84532,
  method: 'userWithdraw',
  replay: false,
  relay: null,
  ...over,
})

test('出金憑證：金額必須是字串、簽名 65 bytes、函式名稱只接受兩種', () => {
  const p = parseWithdrawProof(proof())
  assert.equal(p.amount, '2500000')
  assert.equal(p.relay, null)
  assert.equal(parseWithdrawProof(proof({ relay: { requestId: 'r-1', status: 'QUEUED', txHash: null } })).relay?.requestId, 'r-1')
  assert.throws(() => parseWithdrawProof(proof({ amount: 2500000 })), /amount/)
  assert.throws(() => parseWithdrawProof(proof({ signature: '0x1234' })), /signature/)
  assert.throws(() => parseWithdrawProof(proof({ method: 'transfer' })), /method/)
})

test('Exit 紀錄：未知狀態顯示為 UNKNOWN，領回金額未知為 null', () => {
  const rows = parseExitList({
    data: [{ exitId: '7', amount: '100', claimable: '100', requestedAt: 1, claimableAt: 2, status: 'ACTIVE', payout: null }],
  })
  assert.equal(rows[0].status, 'ACTIVE')
  assert.equal(rows[0].payout, null)
  assert.equal(parseExitList({ data: [{ exitId: '8', amount: '1', claimable: '1', status: 'weird', payout: '1' }] })[0].status, 'UNKNOWN')
  assert.throws(() => parseExitList({ data: [{ exitId: 'x', amount: '1', claimable: '1' }] }), /exitId/)
})

const dispute = (over = {}) => ({
  id: 'd-1',
  onChainDisputeId: '0x' + 'cd'.repeat(32),
  macaroonId: '5f0c0e2a-91b4-4c1e-9a3d-000000000000',
  userAddress: USER,
  providerAddress: PROV,
  reason: 'OVERCHARGE',
  status: 'EVIDENCE_PERIOD',
  resolution: null,
  disputedAmount: '1000000',
  bondAmount: '100000',
  refundAmount: null,
  slashAmount: null,
  paidFromBalance: null,
  paidFromStake: null,
  unpaid: null,
  evidenceDeadline: 1_760_172_800,
  resolvedAt: null,
  openedTxHash: '0x' + '11'.repeat(32),
  closedTxHash: null,
  createdAt: '2026-10-05T00:00:00.000Z',
  ...over,
})

test('爭議清單與明細：證據角色大小寫統一，鏈上編號格式不符視為未知', () => {
  const list = parseDisputeList({ data: [dispute(), dispute({ id: 'd-2', onChainDisputeId: 'nope', status: 'lowercase' })], pagination: page })
  assert.equal(list.data[0].onChainDisputeId?.length, 66)
  assert.equal(list.data[1].onChainDisputeId, null)
  assert.equal(list.data[1].status, 'UNKNOWN')
  const detail = parseDisputeDetail({ ...dispute(), evidences: [{ submitterAddress: PROV, submitterRole: 'provider', evidenceHash: '0x' + 'ee'.repeat(32), createdAt: null }] })
  assert.equal(detail.evidences[0].submitterRole, 'PROVIDER')
  assert.throws(() => parseDisputeList({ data: [dispute({ disputedAmount: 1 })], pagination: page }), /disputedAmount/)
})

const ticket = {
  macaroonId: '5f0c0e2a-91b4-4c1e-9a3d-000000000000',
  macaroonIdHash: '0x' + 'ab'.repeat(32),
  userAddress: USER,
  providerAddress: PROV,
  maxCapAmount: '1000000',
  actualAmount: '400000',
  status: 'SETTLED',
  onChainStatus: 'POSTED',
}

test('結算狀態：鏈上未知（null）與未結算分開；開爭議參數要求 bytes32', () => {
  const unknown = parseSettlementView({ ticket, onChain: null, dispute: null, disputeParams: null })
  assert.equal(unknown.onChain, null)
  const pending = parseSettlementView({ ticket, onChain: { settled: false }, dispute: null, disputeParams: null })
  assert.deepEqual(pending.onChain, { settled: false })
  const settled = parseSettlementView({
    ticket,
    onChain: { settled: true, user: USER, provider: PROV, amount: '400000', postedAt: 1_760_000_000 },
    dispute: null,
    disputeParams: { contract: VAULT, macaroonId: ticket.macaroonIdHash, maxDisputableAmount: '400000', windowEndsAt: 1_760_259_200, bondForFullAmount: '100000' },
  })
  assert.equal(settled.disputeParams?.maxDisputableAmount, '400000')
  assert.throws(
    () => parseSettlementView({ ticket, onChain: null, dispute: null, disputeParams: { contract: VAULT, macaroonId: 'abc', maxDisputableAmount: '1', windowEndsAt: 1, bondForFullAmount: '1' } }),
    /macaroonId/
  )
})

test('結算證據：只接受 x402-evidence-v3；證據包原樣保留；nextCursor 缺漏（舊版 Gateway）與 null 分開', () => {
  const body = { data: [{ macaroonId: ticket.macaroonId, status: 'SETTLED', onChainStatus: 'QUEUED', evidence: { version: 'x402-evidence-v3', chainId: 84532 } }], pagination: page }
  const parsed = parseEvidencePage(body)
  assert.equal(parsed.data[0].evidence, body.data[0].evidence)
  assert.equal(parsed.data[0].onChainStatus, 'QUEUED')
  // N-10：不再有「下載時原樣寫入」卻沒人使用的 raw 欄位
  assert.equal('raw' in parsed, false)
  assert.equal(parsed.nextCursor, undefined)
  assert.equal(parseEvidencePage({ ...body, nextCursor: null }).nextCursor, null)
  assert.equal(parseEvidencePage({ ...body, nextCursor: 'MjAyNi0xMC0yN1Q=:5b0f' }).nextCursor, 'MjAyNi0xMC0yN1Q=:5b0f')
  assert.throws(() => parseEvidencePage({ ...body, nextCursor: 'a b&c' }), /nextCursor/)
  assert.throws(() => parseEvidencePage({ ...body, nextCursor: 12 }), /nextCursor/)
  assert.throws(() => parseEvidencePage({ ...body, data: [{ ...body.data[0], evidence: { version: 'v2' } }] }), /version/)
})

test('Gasless 設定：未啟用時沒有入金設定；nonce 標籤必須是 bytes32', () => {
  assert.equal(parseGaslessConfig({ enabled: false, deposit: { enabled: false }, withdraw: { enabled: false } }).deposit, null)
  const cfg = parseGaslessConfig({
    enabled: true,
    deposit: {
      enabled: true,
      chainId: 84532,
      router: VAULT,
      usdc: USDC,
      vault: VAULT,
      minFee: '50000',
      minAmount: '1000000',
      maxAmount: '1000000000',
      minValiditySeconds: 300,
      usdcDomain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC },
      feeRecipient: PROV,
      nonce: { tag: '0x' + '12'.repeat(32) },
    },
    withdraw: { enabled: true, fee: '0', dailyLimit: 3 },
  })
  assert.equal(cfg.deposit?.minFee, '50000')
  assert.equal(cfg.withdraw.dailyLimit, 3)
})

test('代送請求：入帳狀態與出金紀錄分開解析', () => {
  const r = parseRelayRequest({
    id: '9b2f7d1e-0000-4000-8000-000000000000',
    kind: 'DEPOSIT',
    status: 'CONFIRMED',
    finalized: false,
    chainId: 84532,
    account: USER,
    beneficiary: USER,
    amount: '10000000',
    fee: '50000',
    netAmount: '9950000',
    txHash: '0x' + '22'.repeat(32),
    credit: { onChain: true, ledgerApplied: false },
    createdAt: 1_760_000_000,
  })
  assert.deepEqual(r.credit, { onChain: true, ledgerApplied: false })
  assert.equal(r.withdrawal, null)
})

test('Zap：未啟用的一側為 null；報價的金額與路徑必須合法', () => {
  const cfg = parseZapConfig({
    destination: {
      enabled: true,
      quotable: true,
      chainId: 84532,
      router: VAULT,
      usdc: USDC,
      weth: PROV,
      tokens: [{ address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18, native: true }],
    },
    source: { enabled: false },
    defaultSlippageBps: 50,
    maxSlippageBps: 300,
    deadlineSeconds: 600,
  })
  assert.equal(cfg.destination?.tokens[0].native, true)
  assert.equal(cfg.source, null)
  const quote = {
    chainId: 84532,
    router: VAULT,
    tokenIn: '0x0000000000000000000000000000000000000000',
    native: true,
    amountIn: '1000000000000000',
    amountOut: '2500000',
    minUsdcOut: '2487500',
    slippageBps: 50,
    swaps: [{ tokenIn: '0x0000000000000000000000000000000000000000', amountIn: '1000000000000000', path: '0xabcdef' }],
    value: '1000000000000000',
    deadline: 1_760_000_600,
    approval: null,
    route: { path: '0xabcdef', tokens: [PROV, USDC], fees: [500] },
  }
  assert.equal(parseZapQuote(quote).minUsdcOut, '2487500')
  assert.equal(parseZapQuote(quote).route.path, '0xabcdef')
  assert.equal(parseZapConfig({ destination: { enabled: true, chainId: 84532, router: VAULT, usdc: USDC, weth: PROV, quoter: USER, tokens: [] } }).destination?.quoter, USER)
  assert.throws(() => parseZapQuote({ ...quote, route: { tokens: [PROV, USDC], fees: [500] } }), /route\.path/)
  assert.throws(() => parseZapQuote({ ...quote, swaps: [{ ...quote.swaps[0], path: 'zz' }] }), /path/)
  assert.throws(() => parseZapQuote({ ...quote, minUsdcOut: 2487500 }), /minUsdcOut/)
})

test('meta：周邊功能旗標與最低出金金額；未提供時為 null（未知）', () => {
  const base = {
    chainId: 84532,
    caip2: 'eip155:84532',
    deployment: { deployBlock: 1, contracts: { vault: VAULT } },
    usdcDecimals: 6,
    params: { reportGrace: 900, minWithdrawAmount: '1000000' },
    indexer: { status: 'synced' },
  }
  const minimal = parseMeta(base)
  assert.equal(minimal.minWithdrawAmount, '1000000')
  assert.deepEqual(minimal.features, { crosschain: null, gasless: null, zap: null })
  const full = parseMeta({
    ...base,
    crosschain: { enabled: true },
    gasless: { enabled: true, deposit: true, burn: false, withdraw: true },
    zap: { destination: true, source: false },
    governance: { timelock: false },
  })
  assert.deepEqual(full.features.gasless, { deposit: true, burn: false, withdraw: true, burnSourceChainIds: null })
  assert.deepEqual(full.features.zap, { destination: true, source: false, sourceChainIds: null })
  assert.equal(full.features.crosschain, true)
  assert.equal(full.timelock, false)
  // 總開關關閉時，子項一律視為停用
  assert.deepEqual(parseMeta({ ...base, gasless: { enabled: false, deposit: true, burn: true, withdraw: true } }).features.gasless, {
    deposit: false,
    burn: false,
    withdraw: false,
    burnSourceChainIds: null,
  })
})

test('meta：多條來源鏈的免 gas 燒毀與跨鏈 Zap 依 chainId 清單判斷；舊版只有布林值時代表第一條來源鏈', () => {
  const base = { chainId: 84532, caip2: 'eip155:84532', deployment: { contracts: { vault: VAULT } }, usdcDecimals: 6, indexer: { status: 'synced' } }
  const meta = parseMeta({
    ...base,
    gasless: { enabled: true, burn: true, burnSourceChainIds: [11155111, 421614, 'x', -1] },
    zap: { destination: false, source: true, sourceChainIds: [421614] },
  })
  assert.deepEqual(meta.features.gasless.burnSourceChainIds, [11155111, 421614], '不合法的項目略過')
  assert.deepEqual(meta.features.zap.sourceChainIds, [421614])
  const g = meta.features.gasless
  const z = meta.features.zap
  assert.equal(sourceFeatureEnabled(g.burn, g.burnSourceChainIds, 421614, false), true)
  assert.equal(sourceFeatureEnabled(z.source, z.sourceChainIds, 11155111, true), false, '清單沒有這條鏈：即使是第一條也停用')
  assert.equal(sourceFeatureEnabled(z.source, z.sourceChainIds, 421614, false), true)
  // 布林值為 false 時一律停用
  assert.equal(sourceFeatureEnabled(false, [421614], 421614, false), false)
  // 舊版 Gateway：沒有清單，布林值只代表第一條來源鏈
  assert.equal(sourceFeatureEnabled(true, null, 11155111, true), true)
  assert.equal(sourceFeatureEnabled(true, null, 421614, false), false)
})
