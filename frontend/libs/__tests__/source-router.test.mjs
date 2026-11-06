import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { encodeFunctionData } from 'viem'
import { parseGaslessConfig, parseRelayRequest, parseZapConfig, parseZapQuote } from '../api/funds.ts'
import { parseDeploymentPin } from '../config.ts'
import { SOURCE_ROUTER_ABI } from '../contracts.ts'
import {
  BURN_MAX_FEE_BPS,
  burnTermsProblems,
  finalityFor,
  gaslessBurnConfigProblems,
  sourceRouterChainProblems,
  sourceRouterPinProblems,
  zapBurnQuoteProblems,
} from '../crosschain/source-router.ts'
import { BURN_TAG, sourceRouterBurnNonce } from '../protocol.ts'
import { independentZapCheck, validateZapQuote } from '../zap-validate.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
let ethers = null
try {
  ethers = createRequire(path.resolve(here, '../../../Backend/package.json'))('ethers').ethers
} catch {
  ethers = null
}
const SKIP = ethers === null ? '後端套件未安裝（在 Backend/ 執行 npm ci 後才能交叉核對）' : false

// 值取自 foundry/deployments/11155111.source-router.json
const ROUTER = '0x1f256ae0941f9Ba3DBC22823034D745B7318Dec1'
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238'
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14'
const MESSENGER = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA'
const QUOTER = '0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3'
const SOLVER = '0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23'
const OTHER = '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF'
const USER = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf'
const SALT = `0x${'ab'.repeat(32)}`

const TARGET = {
  source: { chainId: 11155111, usdc: USDC, tokenMessenger: MESSENGER },
  destination: { chainId: 84532, domain: 6, solver: SOLVER },
}

const BURN_CONFIG = {
  enabled: true,
  deposit: { enabled: false },
  burn: {
    enabled: true,
    chainId: 11155111,
    router: ROUTER,
    usdc: USDC,
    destinationChainId: 84532,
    destinationDomain: 6,
    solver: SOLVER,
    minFee: '50000',
    minAmount: '1000000',
    maxAmount: '1000000000',
    minValiditySeconds: 300,
    finality: { fast: 1000, standard: 2000 },
    usdcDomain: { name: 'USDC', version: '2', chainId: 11155111, verifyingContract: USDC },
    feeRecipient: OTHER,
    relayer: OTHER,
    nonce: { tag: BURN_TAG, fields: [], types: [] },
  },
  withdraw: { enabled: false },
}

test('燒毀 nonce：標籤與 abi.encode 與獨立實作（ethers）一致，任何條件改變 nonce 就不同', { skip: SKIP }, () => {
  assert.equal(BURN_TAG, ethers.id('x402.SourceRouter.burnWithAuthorization'))
  const args = { chainId: 11155111, router: ROUTER, beneficiary: USER, fee: BigInt(50_000), feeRecipient: OTHER, maxFee: BigInt(1000), minFinalityThreshold: 2000, salt: SALT }
  const expected = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'address', 'address', 'uint256', 'address', 'uint256', 'uint32', 'bytes32'],
      [BURN_TAG, args.chainId, args.router, args.beneficiary, args.fee, args.feeRecipient, args.maxFee, args.minFinalityThreshold, args.salt]
    )
  )
  assert.equal(sourceRouterBurnNonce(args), expected)
  for (const changed of [{ beneficiary: OTHER }, { fee: BigInt(50_001) }, { feeRecipient: USER }, { maxFee: BigInt(1001) }, { minFinalityThreshold: 1000 }, { salt: `0x${'cd'.repeat(32)}` }, { router: OTHER }, { chainId: 1 }]) {
    assert.notEqual(sourceRouterBurnNonce({ ...args, ...changed }), expected, Object.keys(changed)[0])
  }
})

test('zapAndBurn 的 calldata 與獨立實作（ethers）相同', { skip: SKIP }, () => {
  const iface = new ethers.Interface([
    'function zapAndBurn(tuple(address tokenIn, uint256 amountIn, bytes path)[] swaps, uint256 minUsdcOut, uint256 deadline, tuple(address beneficiary, bytes32 salt, uint256 maxFee, uint32 minFinalityThreshold) p) payable returns (uint256)',
  ])
  const swap = { tokenIn: '0x0000000000000000000000000000000000000000', amountIn: BigInt(10) ** BigInt(16), path: `${WETH.toLowerCase()}0001f4${USDC.slice(2).toLowerCase()}` }
  const params = { beneficiary: USER, salt: SALT, maxFee: BigInt(1000), minFinalityThreshold: 2000 }
  const mine = encodeFunctionData({ abi: SOURCE_ROUTER_ABI, functionName: 'zapAndBurn', args: [[swap], BigInt(24_000_000), BigInt(1_800_000_000), params] })
  assert.equal(mine, iface.encodeFunctionData('zapAndBurn', [[swap], BigInt(24_000_000), BigInt(1_800_000_000), params]))
})

test('前端手寫的 SourceRouter ABI 與合約產生的 ABI 一致', () => {
  const generated = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/src/chain/abis.generated.json'), 'utf8'))
  const type = (x) => (x.type.startsWith('tuple') ? `(${x.components.map(type).join(',')})${x.type.slice(5)}` : x.type)
  const sig = (f) => `${f.name}(${f.inputs.map(type).join(',')})->(${(f.outputs ?? []).map(type).join(',')}) ${f.stateMutability}`
  for (const entry of SOURCE_ROUTER_ABI) {
    const match = generated.SourceRouter.find((g) => g.type === 'function' && g.name === entry.name)
    assert.ok(match, `SourceRouter.${entry.name} 不在合約的 ABI 中`)
    assert.equal(sig(entry), sig(match), entry.name)
  }
})

test('finality 依使用者選的方式決定，不採信 Gateway', () => {
  assert.equal(finalityFor('solver'), 2000)
  assert.equal(finalityFor('fast'), 1000)
  const ok = { amount: BigInt(10_000_000), maxFee: BigInt(1000), minFinalityThreshold: 2000, mode: 'solver' }
  assert.deepEqual(burnTermsProblems(ok), [])
  assert.equal(burnTermsProblems({ ...ok, minFinalityThreshold: 1000 }).length, 1)
  assert.deepEqual(burnTermsProblems({ ...ok, mode: 'fast', minFinalityThreshold: 1000 }), [])
})

test('Circle 費用上限：不得超過燒毀金額的 0.25%，也不得不小於燒毀金額', () => {
  const base = { amount: BigInt(10_000_000), minFinalityThreshold: 2000, mode: 'solver' }
  const limit = (base.amount * BigInt(BURN_MAX_FEE_BPS)) / BigInt(10_000)
  assert.deepEqual(burnTermsProblems({ ...base, maxFee: BigInt(0) }), [])
  assert.deepEqual(burnTermsProblems({ ...base, maxFee: limit }), [])
  assert.equal(burnTermsProblems({ ...base, maxFee: limit + BigInt(1) }).length, 1)
  assert.equal(burnTermsProblems({ ...base, maxFee: base.amount }).length, 1)
})

test('/gasless/config 的 burn：解析與逐項核對', () => {
  const parsed = parseGaslessConfig(BURN_CONFIG)
  assert.equal(parsed.deposit, null)
  assert.equal(parsed.burn.router, ROUTER)
  assert.equal(parsed.burn.nonceTag, BURN_TAG)
  assert.deepEqual(gaslessBurnConfigProblems(parsed.burn, TARGET), [])
  assert.equal(parseGaslessConfig({ enabled: true, burn: { enabled: false } }).burn, null)

  const broken = (patch) => gaslessBurnConfigProblems({ ...parsed.burn, ...patch }, TARGET)
  assert.equal(broken({ chainId: 84532 }).length, 1)
  assert.equal(broken({ usdc: OTHER }).length, 1)
  assert.equal(broken({ destinationChainId: 1 }).length, 1)
  assert.equal(broken({ destinationDomain: 3 }).length, 1)
  assert.equal(broken({ solver: OTHER }).length, 1)
  assert.equal(broken({ nonceTag: `0x${'11'.repeat(32)}` }).length, 1)
  assert.equal(broken({ usdcDomain: null }).length, 1)
  // domain 是目標鏈的 USDC：簽出來的授權在來源鏈無效
  assert.equal(broken({ usdcDomain: { ...parsed.burn.usdcDomain, chainId: 84532 } }).length, 1)
  assert.equal(broken({ usdcDomain: { ...parsed.burn.usdcDomain, verifyingContract: OTHER } }).length, 1)
})

test('代送請求的 burn 欄位', () => {
  const base = { id: 'a1b2c3d4-0000-4000-8000-0000000000bb', kind: 'BURN', status: 'CONFIRMED', account: USER, amount: '1000000', fee: '50000', netAmount: '950000', txHash: `0x${'ab'.repeat(32)}` }
  assert.equal(parseRelayRequest(base).burn, null)
  assert.deepEqual(parseRelayRequest({ ...base, burn: { maxFee: '0', minFinalityThreshold: 2000, hookSalt: SALT, crossChainDepositId: null } }).burn, { crossChainDepositId: null })
  assert.deepEqual(parseRelayRequest({ ...base, burn: { crossChainDepositId: 'abc' } }).burn, { crossChainDepositId: 'abc' })
})

test('SourceRouter：釘選值與鏈上設定', () => {
  const { deployment } = parseDeploymentPin(
    JSON.stringify({
      chainId: 84532,
      vault: OTHER,
      exitManager: OTHER,
      registry: OTHER,
      dispute: OTHER,
      solver: SOLVER,
      sourceChainId: 11155111,
      sourceDomain: 0,
      sourceTokenMessenger: MESSENGER,
      sourceRouter: ROUTER,
      sourceQuoter: QUOTER,
    }),
    84532
  )
  assert.equal(deployment.crosschain.sourceQuoter, QUOTER)
  assert.deepEqual(sourceRouterPinProblems(null, { router: OTHER }), [], '沒有釘選時由畫面揭露信任 Gateway')
  assert.deepEqual(sourceRouterPinProblems(deployment, { router: ROUTER.toLowerCase(), quoter: QUOTER }), [])
  assert.equal(sourceRouterPinProblems(deployment, { router: OTHER }).length, 1)
  assert.equal(sourceRouterPinProblems(deployment, { router: ROUTER, quoter: OTHER }).length, 1)
  const noRouter = { ...deployment, crosschain: { ...deployment.crosschain, sourceRouter: null } }
  assert.equal(sourceRouterPinProblems(noRouter, { router: ROUTER }).length, 1)

  const read = { usdc: USDC, tokenMessenger: MESSENGER, destinationDomain: 6, destinationSolver: `0x${'0'.repeat(24)}${SOLVER.slice(2).toLowerCase()}` }
  assert.deepEqual(sourceRouterChainProblems(read, TARGET), [])
  assert.equal(sourceRouterChainProblems({ ...read, usdc: OTHER }, TARGET).length, 1)
  assert.equal(sourceRouterChainProblems({ ...read, tokenMessenger: OTHER }, TARGET).length, 1)
  assert.equal(sourceRouterChainProblems({ ...read, destinationDomain: 3 }, TARGET).length, 1)
  // 假 Router 把款項鑄給別的 Solver
  assert.equal(sourceRouterChainProblems({ ...read, destinationSolver: `0x${'0'.repeat(24)}${OTHER.slice(2).toLowerCase()}` }, TARGET).length, 1)
})

const PATH = `${WETH.toLowerCase()}0001f4${USDC.slice(2).toLowerCase()}`
const ZAP_QUOTE = {
  chainId: 11155111,
  kind: 'burn',
  router: ROUTER,
  method: 'zapAndBurn',
  tokenIn: '0x0000000000000000000000000000000000000000',
  native: true,
  amountIn: '10000000000000000',
  route: { path: PATH, tokens: [WETH, USDC], fees: [500], hops: 1 },
  amountOut: '25000000',
  minUsdcOut: '24875000',
  slippageBps: 50,
  swaps: [{ tokenIn: '0x0000000000000000000000000000000000000000', amountIn: '10000000000000000', path: PATH }],
  value: '10000000000000000',
  deadline: 1_800_000_600,
  approval: null,
  burn: { mode: 'solver', minFinalityThreshold: 2000, maxFee: '0', destinationChainId: 84532 },
  quotedAtBlock: 100,
  indicative: true,
}
const ZAP_EXPECT = { chainId: 11155111, router: ROUTER, usdc: USDC, weth: WETH, tokenIn: null, amountIn: BigInt('10000000000000000'), slippageBps: 50, nowSec: 1_800_000_000 }

test('跨鏈 Zap 報價：來源鏈與來源鏈的 Router 才會通過，燒毀條件另外核對', () => {
  const quote = parseZapQuote(ZAP_QUOTE)
  assert.deepEqual(quote.burn, ZAP_QUOTE.burn)
  assert.equal(parseZapQuote({ ...ZAP_QUOTE, burn: undefined }).burn, null)
  assert.equal(validateZapQuote(quote, ZAP_EXPECT).ok, true)
  assert.equal(validateZapQuote(quote, { ...ZAP_EXPECT, chainId: 84532 }).ok, false, '目標鏈的 Zap 不能拿來源鏈的報價')
  assert.equal(validateZapQuote(quote, { ...ZAP_EXPECT, router: OTHER }).ok, false)

  const expected = { mode: 'solver', destinationChainId: 84532 }
  assert.deepEqual(zapBurnQuoteProblems(quote, expected), [])
  assert.equal(zapBurnQuoteProblems({ ...quote, burn: null }, expected).length, 1, '同鏈報價沒有燒毀條件')
  assert.equal(zapBurnQuoteProblems({ ...quote, burn: { ...quote.burn, destinationChainId: 1 } }, expected).length, 1)
  assert.equal(zapBurnQuoteProblems({ ...quote, burn: { ...quote.burn, mode: 'fast' } }, expected).length, 1)
  assert.equal(zapBurnQuoteProblems({ ...quote, burn: { ...quote.burn, minFinalityThreshold: 1000 } }, expected).length, 1)
  // Circle 費用上限依「最少收到」核對：超過 0.25% 就是異常（24,875,000 × 0.25% = 62,187.5）
  assert.equal(zapBurnQuoteProblems({ ...quote, burn: { ...quote.burn, maxFee: '62188' } }, expected).length, 1)
  assert.deepEqual(zapBurnQuoteProblems({ ...quote, burn: { ...quote.burn, maxFee: '62187' } }, expected), [])
})

test('/zap/config 的 source 與 destination 分開解析', () => {
  const side = { enabled: true, quotable: true, chainId: 11155111, router: ROUTER, method: 'zapAndBurn', usdc: USDC, swapRouter: OTHER, weth: WETH, quoter: QUOTER, mockDex: false, tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }] }
  const parsed = parseZapConfig({ destination: { enabled: false }, source: side, feeTiers: [500], defaultSlippageBps: 50, maxSlippageBps: 300, deadlineSeconds: 600 })
  assert.equal(parsed.destination, null)
  assert.equal(parsed.source.router, ROUTER)
  assert.equal(parsed.source.tokens[0].symbol, 'WETH')
})

test('獨立估價：沒有釘選時只比內部一致性；有釘選時 Gateway 灌低最少收到會被擋下', async () => {
  const quote = parseZapQuote(ZAP_QUOTE)
  const unpinned = await independentZapCheck(null, null, quote, ZAP_EXPECT)
  assert.equal(unpinned.independent, null)
  assert.deepEqual(unpinned.problems, [])

  const reader = { simulateContract: async () => ({ result: [BigInt(25_000_000)] }) }
  const pinned = await independentZapCheck(reader, QUOTER, quote, ZAP_EXPECT)
  assert.equal(pinned.independent, BigInt(25_000_000))
  assert.deepEqual(pinned.problems, [])

  const low = await independentZapCheck(reader, QUOTER, { ...quote, minUsdcOut: '1' }, ZAP_EXPECT)
  assert.equal(low.problems.length, 1)
})
