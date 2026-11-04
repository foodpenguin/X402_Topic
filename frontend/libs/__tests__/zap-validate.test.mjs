// Zap 報價的本地核對（FIX_PLAN F-1、N-6、N-7）：逐一竄改每個欄位都要被拒絕，未竄改的報價通過。
// 報價的形狀依 Backend/src/zap/service.js 的 getQuote（固定一筆 swap）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseZapQuote } from '../api/funds.ts'
import {
  ALLOWED_FEE_TIERS,
  QUOTER_V2_ABI,
  checkIndependentQuote,
  decodeV3Path,
  independentZapQuote,
  validateZapQuote,
} from '../zap-validate.ts'

const ZERO = '0x0000000000000000000000000000000000000000'
const ROUTER = '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df'
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const WETH = '0x4200000000000000000000000000000000000006'
const TKN = '0x1111111111111111111111111111111111111111'
const EVIL = '0x9999999999999999999999999999999999999999'
const QUOTER = '0xC5290058841028F1614F3A6F0F5816cAd0df5E27'
const NOW = 1_790_000_000

const fee = (f) => f.toString(16).padStart(6, '0')
const encodePath = (tokens, fees) => '0x' + tokens.map((t, i) => t.slice(2).toLowerCase() + (i < fees.length ? fee(fees[i]) : '')).join('')

const ETH_PATH = encodePath([WETH, USDC], [500])
const TKN_PATH = encodePath([TKN, WETH, USDC], [3000, 500])

function ethQuote(over = {}) {
  const amountIn = '1000000000000000'
  return parseZapQuote({
    chainId: 84532,
    kind: 'deposit',
    router: ROUTER,
    method: 'zapAndDeposit',
    tokenIn: ZERO,
    native: true,
    amountIn,
    route: { path: ETH_PATH, tokens: [WETH, USDC], fees: [500], hops: 1 },
    amountOut: '2500000',
    minUsdcOut: '2487500',
    slippageBps: 50,
    swaps: [{ tokenIn: ZERO, amountIn, path: ETH_PATH }],
    value: amountIn,
    deadline: NOW + 600,
    approval: null,
    quotedAtBlock: 1,
    indicative: true,
    ...over,
  })
}

function tknQuote(over = {}) {
  const amountIn = '5000000000000000000'
  return parseZapQuote({
    chainId: 84532,
    kind: 'deposit',
    router: ROUTER,
    method: 'zapAndDeposit',
    tokenIn: TKN,
    native: false,
    amountIn,
    route: { path: TKN_PATH, tokens: [TKN, WETH, USDC], fees: [3000, 500], hops: 2 },
    amountOut: '9000000',
    minUsdcOut: '8955000',
    slippageBps: 50,
    swaps: [{ tokenIn: TKN, amountIn, path: TKN_PATH }],
    value: '0',
    deadline: NOW + 600,
    approval: { token: TKN, spender: ROUTER, amount: amountIn },
    quotedAtBlock: 1,
    indicative: true,
    ...over,
  })
}

const ethExpected = { chainId: 84532, router: ROUTER, usdc: USDC, weth: WETH, tokenIn: null, amountIn: BigInt('1000000000000000'), slippageBps: 50, nowSec: NOW }
const tknExpected = { ...ethExpected, tokenIn: TKN, amountIn: BigInt('5000000000000000000') }

/** 完整的送出前檢查：逐欄位核對＋獨立估價（independent = 釘選 QuoterV2 的估價） */
function problemsOf(quote, expected, independent) {
  const result = validateZapQuote(quote, expected)
  const problems = result.ok ? [] : [...result.problems]
  try {
    problems.push(
      ...checkIndependentQuote({ minUsdcOut: BigInt(quote.minUsdcOut), amountOut: BigInt(quote.amountOut), independent, slippageBps: expected.slippageBps })
    )
  } catch {
    problems.push('金額格式錯誤')
  }
  return problems
}

test('路徑解碼：token(20) | fee(3) | token(20)…；格式錯誤回傳 null', () => {
  assert.deepEqual(decodeV3Path(ETH_PATH), { tokens: [WETH.toLowerCase(), USDC.toLowerCase()], fees: [500] })
  assert.deepEqual(decodeV3Path(TKN_PATH)?.fees, [3000, 500])
  assert.equal(decodeV3Path('0x'), null)
  assert.equal(decodeV3Path(ETH_PATH.slice(0, -2)), null)
  assert.equal(decodeV3Path('0xzz'), null)
  assert.deepEqual(ALLOWED_FEE_TIERS, [100, 500, 3000, 10000])
})

test('未竄改的報價通過（ETH 與 ERC-20 經 WETH 兩跳），並回傳由 swaps[0].path 解碼的路徑', () => {
  assert.deepEqual(problemsOf(ethQuote(), ethExpected, BigInt(2_500_000)), [])
  assert.deepEqual(problemsOf(tknQuote(), tknExpected, BigInt(9_000_000)), [])
  const ok = validateZapQuote(tknQuote(), tknExpected)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.route.tokens, [TKN, WETH, USDC].map((a) => a.toLowerCase()))
})

test('逐一竄改：每一種都被拒絕', () => {
  const independent = BigInt(2_500_000)
  const evilPath = encodePath([WETH, EVIL, USDC], [500, 500])
  const badFeePath = encodePath([WETH, USDC], [2500])
  const cases = {
    'minUsdcOut = 1': ethQuote({ minUsdcOut: '1' }),
    'amountOut 與 minUsdcOut 同時改成 1': ethQuote({ amountOut: '1', minUsdcOut: '1' }),
    '兩筆 swap、value 加倍': ethQuote({ swaps: [ethQuote().swaps[0], ethQuote().swaps[0]], value: '2000000000000000' }),
    'value 加倍': ethQuote({ value: '2000000000000000' }),
    '路徑中段換成不在允許清單的代幣': ethQuote({ swaps: [{ ...ethQuote().swaps[0], path: evilPath }], route: { path: evilPath, tokens: [WETH, EVIL, USDC], fees: [500, 500] } }),
    '不允許的 fee tier': ethQuote({ swaps: [{ ...ethQuote().swaps[0], path: badFeePath }], route: { path: badFeePath, tokens: [WETH, USDC], fees: [2500] } }),
    '滑價不符': ethQuote({ slippageBps: 300, minUsdcOut: '2425000' }),
    '實際路徑與說明的路徑不同（N-7）': ethQuote({ swaps: [{ ...ethQuote().swaps[0], path: evilPath }] }),
    'Router 不同': ethQuote({ router: EVIL }),
    '輸入數量不同': ethQuote({ swaps: [{ ...ethQuote().swaps[0], amountIn: '1' }] }),
    'ETH 輸入卻要求授權': ethQuote({ approval: { token: WETH, spender: ROUTER, amount: '1000000000000000' } }),
    '報價已過期': ethQuote({ deadline: NOW }),
    '路徑最後不是 USDC': ethQuote({ swaps: [{ ...ethQuote().swaps[0], path: encodePath([WETH, EVIL], [500]) }], route: { path: encodePath([WETH, EVIL], [500]), tokens: [WETH, EVIL], fees: [500] } }),
    '試算與獨立估價相差超過 0.5%': ethQuote({ amountOut: '2600000', minUsdcOut: '2487500' }),
  }
  for (const [name, quote] of Object.entries(cases)) {
    assert.ok(problemsOf(quote, ethExpected, independent).length > 0, name)
  }

  const tknIndependent = BigInt(9_000_000)
  const tknCases = {
    'approval.amount 加大（N-6）': tknQuote({ approval: { token: TKN, spender: ROUTER, amount: '5000000000000000001' } }),
    '授權對象不是 Router': tknQuote({ approval: { token: TKN, spender: EVIL, amount: '5000000000000000000' } }),
    'ERC-20 輸入沒有授權內容': tknQuote({ approval: null }),
    'ERC-20 輸入附帶 ETH': tknQuote({ value: '1' }),
    'swap 的輸入代幣與報價不同': tknQuote({ swaps: [{ ...tknQuote().swaps[0], tokenIn: WETH }] }),
  }
  for (const [name, quote] of Object.entries(tknCases)) {
    assert.ok(problemsOf(quote, tknExpected, tknIndependent).length > 0, name)
  }
})

test('最低產出以獨立估價核對：只和 Gateway 自己的試算比，同時竄改兩個欄位就擋不住', () => {
  // 兩個欄位同時被改成 1：與 amountOut 的比例仍然成立，但與獨立估價相比被拒絕
  assert.deepEqual(checkIndependentQuote({ minUsdcOut: BigInt(1), amountOut: BigInt(1), independent: BigInt(1), slippageBps: 50 }), [])
  assert.ok(checkIndependentQuote({ minUsdcOut: BigInt(1), amountOut: BigInt(1), independent: BigInt(2_500_000), slippageBps: 50 }).length >= 1)
  // 恰好等於下限通過；少 1 不通過
  assert.deepEqual(checkIndependentQuote({ minUsdcOut: BigInt(2_487_500), amountOut: BigInt(2_500_000), independent: BigInt(2_500_000), slippageBps: 50 }), [])
  assert.equal(checkIndependentQuote({ minUsdcOut: BigInt(2_487_499), amountOut: BigInt(2_500_000), independent: BigInt(2_500_000), slippageBps: 50 }).length, 1)
  // 試算差 0.5% 以內通過、超過不通過
  assert.deepEqual(checkIndependentQuote({ minUsdcOut: BigInt(2_487_500), amountOut: BigInt(2_512_500), independent: BigInt(2_500_000), slippageBps: 50 }), [])
  assert.equal(checkIndependentQuote({ minUsdcOut: BigInt(2_487_500), amountOut: BigInt(2_512_501), independent: BigInt(2_500_000), slippageBps: 50 }).length, 1)
  assert.equal(checkIndependentQuote({ minUsdcOut: BigInt(1), amountOut: BigInt(1), independent: BigInt(0), slippageBps: 50 }).length, 1)
})

test('獨立估價：以 eth_call 呼叫釘選的 QuoterV2.quoteExactInput(path, amountIn)', async () => {
  const calls = []
  const reader = {
    simulateContract: async (args) => {
      calls.push(args)
      return { result: [BigInt(2_499_000), [], [], BigInt(0)] }
    },
  }
  const out = await independentZapQuote(reader, QUOTER, ETH_PATH, BigInt('1000000000000000'))
  assert.equal(out, BigInt(2_499_000))
  assert.equal(calls[0].address, QUOTER)
  assert.equal(calls[0].abi, QUOTER_V2_ABI)
  assert.equal(calls[0].functionName, 'quoteExactInput')
  assert.deepEqual(calls[0].args, [ETH_PATH, BigInt('1000000000000000')])
  // RPC 失敗時拋出，由呼叫端停止送出
  await assert.rejects(independentZapQuote({ simulateContract: async () => { throw new Error('rpc down') } }, QUOTER, ETH_PATH, BigInt(1)))
})

// ── 第二輪審查（滑價上下限、驗證過的 WETH、候選路徑）────────────────────────

import {
  ZAP_MAX_SLIPPAGE_BPS,
  ZAP_SLIPPAGE_CHOICES,
  assessZapRoute,
  encodeV3Path,
  initialSlippageBps,
  isValidSlippageBps,
  quoteZapCandidates,
  zapCandidates,
} from '../zap-validate.ts'

test('滑價：只接受 0 < bps ≤ 上限的整數；Gateway 的預設值不在固定選項內就不採用', () => {
  assert.equal(ZAP_MAX_SLIPPAGE_BPS, Math.max(...ZAP_SLIPPAGE_CHOICES))
  for (const bad of [0, -1, 10000, 20000, 50.5, NaN, '50', null]) assert.equal(isValidSlippageBps(bad), false, String(bad))
  for (const ok of ZAP_SLIPPAGE_CHOICES) assert.equal(isValidSlippageBps(ok), true)
  assert.equal(initialSlippageBps(100), 100)
  assert.equal(initialSlippageBps(10000), 50)
  assert.equal(initialSlippageBps(12.5), 50)
  assert.equal(initialSlippageBps(undefined), 50)
  assert.equal(initialSlippageBps(300, [30, 50]), 50)
})

test('惡意的滑價（≥ 10000 或小數）不會讓下限變成 0，也不會讓核對拋出例外', () => {
  for (const slippageBps of [10000, 12000, 49.5]) {
    const problems = checkIndependentQuote({ minUsdcOut: BigInt(1), amountOut: BigInt(2_500_000), independent: BigInt(2_500_000), slippageBps })
    assert.ok(problems.length > 0, String(slippageBps))
    const quote = ethQuote({ slippageBps: 10000, minUsdcOut: '1' })
    const result = validateZapQuote(quote, { ...ethExpected, slippageBps })
    assert.equal(result.ok, false)
  }
})

test('路徑中段不能繞回輸入代幣或 USDC（WETH → WETH → USDC 不在候選中）', () => {
  const loop = encodePath([WETH, WETH, USDC], [500, 500])
  const result = validateZapQuote(ethQuote({ swaps: [{ ...ethQuote().swaps[0], path: loop }], route: { path: loop, tokens: [WETH, WETH, USDC], fees: [500, 500] } }), ethExpected)
  assert.equal(result.ok, false)
})

test('允許清單只用驗證過的 WETH：Gateway 回報的 WETH 是假的時，經真 WETH 的路徑反而被拒絕', () => {
  // 預期值的 weth 是 Router 在鏈上回報的；報價經過 Gateway 自稱的「WETH」（其實是 EVIL）
  const viaEvil = encodePath([TKN, EVIL, USDC], [3000, 500])
  const quote = tknQuote({ swaps: [{ ...tknQuote().swaps[0], path: viaEvil }], route: { path: viaEvil, tokens: [TKN, EVIL, USDC], fees: [3000, 500] } })
  assert.equal(validateZapQuote(quote, tknExpected).ok, false)
})

test('候選路徑：每個費率的直接路徑，加上經 WETH 的兩跳（共 20 個）；ETH 輸入（從 WETH 出發）只有直接路徑', () => {
  const erc20 = zapCandidates(TKN, USDC, WETH)
  assert.equal(erc20.length, 20)
  assert.equal(new Set(erc20.map((c) => c.path)).size, 20)
  assert.ok(erc20.some((c) => c.path === TKN_PATH))
  for (const c of erc20) assert.equal(validateZapQuote(tknQuote({ swaps: [{ ...tknQuote().swaps[0], path: c.path }], route: { path: c.path, tokens: c.tokens, fees: c.fees } }), tknExpected).ok, true)
  const eth = zapCandidates(WETH, USDC, WETH)
  assert.equal(eth.length, 4)
  assert.ok(eth.some((c) => c.path === ETH_PATH))
  assert.equal(encodeV3Path([WETH, USDC], [500]), ETH_PATH)
})

test('Gateway 選了自己灌了薄流動性的池子：比瀏覽器找到的最佳候選少超過 0.5% → 拒絕', async () => {
  const candidates = zapCandidates(TKN, USDC, WETH)
  // 最佳是直接路徑 500；Gateway 選的兩跳只有 9_000_000（少 10%）
  const prices = new Map(candidates.map((c) => [c.path, c.path === TKN_PATH ? BigInt(9_000_000) : null]))
  prices.set(encodeV3Path([TKN, USDC], [500]), BigInt(10_000_000))
  let active = 0
  let maxActive = 0
  const reader = {
    simulateContract: async ({ args }) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active -= 1
      const price = prices.get(args[0])
      if (price === null || price === undefined) throw new Error('no liquidity')
      return { result: [price, [], [], BigInt(0)] }
    },
  }
  const quotes = await quoteZapCandidates(reader, QUOTER, candidates, BigInt('5000000000000000000'), { concurrency: 4 })
  assert.equal(quotes.length, 20)
  assert.ok(maxActive <= 4)
  const assessed = assessZapRoute(TKN_PATH, candidates, quotes)
  assert.deepEqual(assessed.problems, [])
  assert.equal(assessed.routeQuote, BigInt(9_000_000))
  assert.equal(assessed.best, BigInt(10_000_000))
  const problems = checkIndependentQuote({ minUsdcOut: BigInt(8_955_000), amountOut: BigInt(9_000_000), independent: assessed.routeQuote, slippageBps: 50, best: assessed.best })
  assert.ok(problems.some((p) => p.includes('最佳路徑')))
  // 在 0.5% 以內則通過
  assert.deepEqual(checkIndependentQuote({ minUsdcOut: BigInt(9_910_200), amountOut: BigInt(9_960_000), independent: BigInt(9_960_000), slippageBps: 50, best: BigInt(10_000_000) }), [])
  // 路徑不在候選中、或估價全部失敗
  assert.ok(assessZapRoute(encodePath([TKN, EVIL, USDC], [500, 500]), candidates, quotes).problems.length > 0)
  assert.ok(assessZapRoute(TKN_PATH, candidates, candidates.map(() => null)).problems.length > 0)
})
