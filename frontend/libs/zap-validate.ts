import { t } from '@/libs/i18n'
/**
 * Zap 報價的本地核對（規格 v3 §14；FIX_PLAN F-1、N-6、N-7）。純函式，可直接以 node 測試。
 *
 * Gateway 的報價（Backend/src/zap/service.js）固定只回一筆 swap，每個欄位都能以等式核對。合約
 * （RouterBase._swapAll）會擋下部分成交、路徑頭尾不符與 msg.value 不符，但擋不住 minUsdcOut 過低與路徑中段：
 * 報價方可以把路徑導經自己控制的池子，或把最低產出改成 1，讓交易被三明治攻擊吃掉。所以送出前：
 *   1. validateZapQuote：逐欄位核對報價就是使用者要的這筆交易，並限制路徑只經過允許的代幣與費率。
 *   2. checkIndependentQuote：以釘選的 QuoterV2 在瀏覽器自己的 RPC 估價，最低產出不得低於
 *      「獨立估價 × (1 − 使用者選的滑價)」，Gateway 的試算也不得與獨立估價相差超過 0.5%。
 *   3. 瀏覽器自己試算整組候選路徑（zapCandidates，與 Backend/src/zap/service.js 的 _candidates 相同形狀），
 *      Gateway 選的路徑不得比最佳候選少超過 0.5%：只估 Gateway 選的那條，擋不住它故意選自己灌了薄流動性的池子。
 * 只和 Gateway 自己的 amountOut 比沒有意義：兩個欄位都來自 Gateway，同時被改成 1 時比例照樣成立。
 * 滑價只接受畫面上固定的選項（ZAP_SLIPPAGE_CHOICES）：Gateway 的預設值沒有上下限，≥ 10000 會讓下限變成 0。
 * WETH 與 USDC 一律用鏈上讀到的值（釘選 Router 的 weth()／usdc()），不採信 Gateway 的 /zap/config。
 */
import type { ZapQuote } from './api/funds'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const ADDRESS_HEX = 40
const FEE_HEX = 6

/** Uniswap v3 的費率檔位（bps 的百分之一）。 */
export const ALLOWED_FEE_TIERS: readonly number[] = [100, 500, 3000, 10000]
/** 路徑最多兩跳（代幣 → WETH → USDC），與 Gateway 的報價一致。 */
export const MAX_HOPS = 2
/** Gateway 的試算與獨立估價最多相差 0.5%；Gateway 選的路徑與最佳候選最多也只能差 0.5%。 */
export const MAX_QUOTE_DEVIATION_BPS = 50
/** 畫面上可選的滑價（bps）；最大值就是允許的上限 */
export const ZAP_SLIPPAGE_CHOICES: readonly number[] = [30, 50, 100, 300]
export const ZAP_MAX_SLIPPAGE_BPS = 300
const DEFAULT_SLIPPAGE_BPS = 50

/** 滑價必須是整數，且 0 < bps ≤ ZAP_MAX_SLIPPAGE_BPS。 */
export function isValidSlippageBps(bps: unknown): bps is number {
  return typeof bps === 'number' && Number.isInteger(bps) && bps > 0 && bps <= ZAP_MAX_SLIPPAGE_BPS
}

/** 初始滑價：Gateway 的預設值只有在固定選項之內才採用，否則用 0.5%。 */
export function initialSlippageBps(gatewayDefault: unknown, choices: readonly number[] = ZAP_SLIPPAGE_CHOICES): number {
  if (typeof gatewayDefault === 'number' && choices.includes(gatewayDefault) && isValidSlippageBps(gatewayDefault)) return gatewayDefault
  return choices.includes(DEFAULT_SLIPPAGE_BPS) ? DEFAULT_SLIPPAGE_BPS : choices.find(isValidSlippageBps) ?? DEFAULT_SLIPPAGE_BPS
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * 解碼 Uniswap v3 的路徑：token(20) | fee(3) | token(20) …。格式不符回傳 null。
 * 回傳的地址為小寫。
 */
export function decodeV3Path(path: string): { tokens: string[]; fees: number[] } | null {
  if (typeof path !== 'string' || !/^0x[0-9a-fA-F]*$/.test(path)) return null
  const hex = path.slice(2).toLowerCase()
  if (hex.length < ADDRESS_HEX * 2 + FEE_HEX || (hex.length - ADDRESS_HEX) % (ADDRESS_HEX + FEE_HEX) !== 0) return null
  const tokens: string[] = [`0x${hex.slice(0, ADDRESS_HEX)}`]
  const fees: number[] = []
  for (let i = ADDRESS_HEX; i < hex.length; i += ADDRESS_HEX + FEE_HEX) {
    fees.push(parseInt(hex.slice(i, i + FEE_HEX), 16))
    tokens.push(`0x${hex.slice(i + FEE_HEX, i + FEE_HEX + ADDRESS_HEX)}`)
  }
  return { tokens, fees }
}

export interface ZapExpectation {
  chainId: number
  /** 要送出交易的 Router（有釘選時就是釘選的 depositRouter） */
  router: string
  usdc: string
  weth: string
  /** ERC-20 地址；ETH 輸入為 null */
  tokenIn: string | null
  amountIn: bigint
  /** 使用者選的滑價上限（bps） */
  slippageBps: number
  nowSec: number
  /** 路徑中段允許的代幣；預設只有 WETH */
  intermediates?: readonly string[]
}

export type ZapCheck = { ok: true; route: { tokens: string[]; fees: number[] } } | { ok: false; problems: string[] }

/** 逐欄位核對報價。全部通過才回傳 ok，並附上由 swaps[0].path 解碼的路徑（畫面顯示用）。 */
export function validateZapQuote(quote: ZapQuote, expected: ZapExpectation): ZapCheck {
  const problems: string[] = []
  const native = expected.tokenIn === null
  const tokenIn = expected.tokenIn ?? ZERO_ADDRESS
  const amountIn = expected.amountIn.toString()

  if (quote.chainId !== expected.chainId) problems.push(t("報價的鏈與目前的部署不同"))
  if (!same(quote.router, expected.router)) problems.push(t("報價中的 Router 與應使用的 Router 不同"))
  if (!(quote.deadline > expected.nowSec)) problems.push(t("報價已過期"))
  if (quote.native !== native || !same(quote.tokenIn, tokenIn)) problems.push(t("報價的輸入代幣與選擇的不同"))
  if (quote.amountIn !== amountIn) problems.push(t("報價的數量與輸入的不同"))
  if (!isValidSlippageBps(expected.slippageBps)) problems.push(t("滑價上限必須是 0～{0}% 之間的固定選項", ZAP_MAX_SLIPPAGE_BPS / 100))
  if (quote.slippageBps !== expected.slippageBps) problems.push(t("報價的滑價上限與你選的不同"))

  let route: { tokens: string[]; fees: number[] } | null = null
  if (quote.swaps.length !== 1) problems.push(t("報價包含 {0} 筆兌換，只接受 1 筆", quote.swaps.length))
  else {
    const swap = quote.swaps[0]
    if (!same(swap.tokenIn, quote.tokenIn)) problems.push(t("兌換的輸入代幣與報價不同"))
    if (swap.amountIn !== amountIn) problems.push(t("兌換的數量與輸入的不同"))
    if (!same(swap.path, quote.route.path)) problems.push(t("實際送出的兌換路徑與報價說明的路徑不同"))
    route = decodeV3Path(swap.path)
    if (!route) problems.push(t("兌換路徑的格式錯誤"))
    else {
      const start = native ? expected.weth : tokenIn
      const allowed = (expected.intermediates ?? [expected.weth]).map((a) => a.toLowerCase())
      if (!same(route.tokens[0], start)) problems.push(native ? t("路徑不是從 WETH 開始") : t("路徑不是從輸入代幣開始"))
      if (!same(route.tokens[route.tokens.length - 1], expected.usdc)) problems.push(t("路徑最後不是 USDC"))
      if (route.fees.length > MAX_HOPS) problems.push(t("路徑超過 {0} 跳", MAX_HOPS))
      const middle = route.tokens.slice(1, -1)
      if (middle.some((t) => !allowed.includes(t.toLowerCase()))) problems.push(t("路徑中段經過不在允許清單內的代幣"))
      // 中段不能繞回輸入代幣或 USDC（例如 WETH → WETH → USDC）：這種路徑不在候選之中，也沒有意義
      if (middle.some((t) => same(t, start) || same(t, expected.usdc))) problems.push(t("路徑中段重複經過輸入代幣或 USDC"))
      if (route.fees.some((f) => !ALLOWED_FEE_TIERS.includes(f))) problems.push(t("路徑使用了不允許的手續費檔位"))
    }
  }

  if (quote.value !== (native ? amountIn : '0')) problems.push(native ? t("要支付的 ETH 與輸入的數量不同") : t("ERC-20 輸入不應附帶 ETH"))
  if (native) {
    if (quote.approval !== null) problems.push(t("ETH 輸入不需要代幣授權，報價卻要求授權"))
  } else if (!quote.approval) problems.push(t("ERC-20 輸入需要授權，報價沒有提供授權內容"))
  else {
    if (!same(quote.approval.token, tokenIn)) problems.push(t("授權的代幣與輸入代幣不同"))
    if (!same(quote.approval.spender, expected.router)) problems.push(t("授權對象不是 Router"))
    if (quote.approval.amount !== amountIn) problems.push(t("授權金額與輸入的數量不同"))
  }

  let min: bigint | null = null
  try {
    min = BigInt(quote.minUsdcOut)
  } catch {
    min = null
  }
  if (min === null || min <= BigInt(0)) problems.push(t("最少收到的 USDC 必須大於 0"))

  if (problems.length > 0 || !route) return { ok: false, problems }
  return { ok: true, route }
}

/**
 * 以獨立估價核對最低產出與試算。independent 是釘選的 QuoterV2 對 swaps[0].path 的估價。
 * 回傳問題清單；空陣列代表通過。
 */
export function checkIndependentQuote(args: {
  minUsdcOut: bigint
  amountOut: bigint
  independent: bigint
  slippageBps: number
  /** 瀏覽器試算的最佳候選；提供時，Gateway 選的路徑（independent）不得比它少超過 0.5% */
  best?: bigint | null
}): string[] {
  const problems: string[] = []
  const tenK = BigInt(10_000)
  if (!isValidSlippageBps(args.slippageBps)) return [t("滑價上限必須是 0～{0}% 之間的固定選項", ZAP_MAX_SLIPPAGE_BPS / 100)]
  if (args.independent <= BigInt(0)) return [t("鏈上獨立估價為 0，無法核對最少收到的金額")]
  if (args.best !== undefined && args.best !== null && args.independent * tenK < args.best * (tenK - BigInt(MAX_QUOTE_DEVIATION_BPS))) {
    problems.push(t("報價選的路徑比瀏覽器找到的最佳路徑少超過 0.5%"))
  }
  const floor = (args.independent * (tenK - BigInt(args.slippageBps))) / tenK
  if (args.minUsdcOut < floor) problems.push(t("最少收到的 USDC 低於鏈上獨立估價扣除你選的滑價後的金額"))
  const diff = args.amountOut > args.independent ? args.amountOut - args.independent : args.independent - args.amountOut
  if (diff * tenK > args.independent * BigInt(MAX_QUOTE_DEVIATION_BPS)) problems.push(t("Gateway 的試算與鏈上獨立估價相差超過 0.5%"))
  return problems
}

/** Uniswap QuoterV2.quoteExactInput（非 view；以 eth_call 呼叫，不會送出交易）。 */
export const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactInput',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountIn', type: 'uint256' },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
      { name: 'initializedTicksCrossedList', type: 'uint32[]' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const

export interface QuoterReader {
  simulateContract: (args: {
    address: `0x${string}`
    abi: typeof QUOTER_V2_ABI
    functionName: 'quoteExactInput'
    args: readonly [`0x${string}`, bigint]
    gas?: bigint
  }) => Promise<{ result: readonly [bigint, ...unknown[]] }>
}

/** 以 eth_call 向 QuoterV2 估價；RPC 失敗或路徑沒有流動性時拋出。 */
export async function independentZapQuote(reader: QuoterReader, quoter: string, path: string, amountIn: bigint): Promise<bigint> {
  const { result } = await reader.simulateContract({
    address: quoter as `0x${string}`,
    abi: QUOTER_V2_ABI,
    functionName: 'quoteExactInput',
    args: [path as `0x${string}`, amountIn],
    // 與 Gateway 相同：限制每次估價的 gas，避免任意代幣的 transfer 耗盡 RPC 額度
    gas: BigInt(3_000_000),
  })
  return BigInt(result[0])
}

/**
 * 以釘選的 QuoterV2 估價整組候選路徑，核對報價路徑接近最佳候選、最少收到不低於獨立估價扣除滑價。
 * 沒有釘選（只在開發環境）時只做報價內部一致性的檢查。同鏈與跨鏈 Zap 共用，reader 必須是 Zap 所在的鏈。
 */
export async function independentZapCheck(
  reader: QuoterReader,
  quoter: string | null,
  quote: ZapQuote,
  expected: ZapExpectation
): Promise<{ independent: bigint | null; best: bigint | null; problems: string[] }> {
  const minUsdcOut = BigInt(quote.minUsdcOut)
  const amountOut = BigInt(quote.amountOut)
  if (!quoter) {
    return { independent: null, best: null, problems: checkIndependentQuote({ minUsdcOut, amountOut, independent: amountOut, slippageBps: expected.slippageBps }) }
  }
  const start = expected.tokenIn ?? expected.weth
  const candidates = zapCandidates(start, expected.usdc, expected.weth)
  const quotes = await quoteZapCandidates(reader, quoter, candidates, expected.amountIn)
  const assessed = assessZapRoute(quote.swaps[0].path, candidates, quotes)
  if (assessed.problems.length > 0 || assessed.routeQuote === null) return { independent: null, best: assessed.best, problems: assessed.problems }
  return {
    independent: assessed.routeQuote,
    best: assessed.best,
    problems: checkIndependentQuote({ minUsdcOut, amountOut, independent: assessed.routeQuote, slippageBps: expected.slippageBps, best: assessed.best }),
  }
}

// ── 候選路徑（瀏覽器自己找最佳路徑）────────────────────────────────────────

/** Uniswap v3 路徑編碼：token(20) | fee(3) | token(20) …（小寫）。 */
export function encodeV3Path(tokens: readonly string[], fees: readonly number[]): string {
  if (tokens.length !== fees.length + 1) throw new Error(t("路徑的代幣與費率數量不符"))
  return `0x${tokens.map((t, i) => t.slice(2).toLowerCase() + (i < fees.length ? fees[i].toString(16).padStart(6, '0') : '')).join('')}`
}

export interface ZapCandidate {
  tokens: string[]
  fees: number[]
  path: string
}

/**
 * 候選路徑（形狀與 Backend/src/zap/service.js 的 _candidates 相同）：每個費率的直接路徑 start → USDC，
 * 以及 start ≠ WETH 時經 WETH 的兩跳（兩段各用所有允許的費率）。4 ＋ 16 ＝ 最多 20 次 eth_call。
 * start 是輸入代幣（ETH 輸入時為 WETH）；WETH 與 USDC 必須是鏈上讀到的值。
 */
export function zapCandidates(start: string, usdc: string, weth: string, tiers: readonly number[] = ALLOWED_FEE_TIERS): ZapCandidate[] {
  const out: ZapCandidate[] = tiers.map((f) => ({ tokens: [start, usdc], fees: [f], path: encodeV3Path([start, usdc], [f]) }))
  if (!same(start, weth)) {
    for (const f1 of tiers) {
      for (const f2 of tiers) out.push({ tokens: [start, weth, usdc], fees: [f1, f2], path: encodeV3Path([start, weth, usdc], [f1, f2]) })
    }
  }
  return out
}

/** 逐一估價（同時最多 concurrency 個請求）；沒有流動性或 RPC 失敗的候選為 null。 */
export async function quoteZapCandidates(
  reader: QuoterReader,
  quoter: string,
  candidates: readonly ZapCandidate[],
  amountIn: bigint,
  options: { concurrency?: number } = {}
): Promise<(bigint | null)[]> {
  const results: (bigint | null)[] = new Array(candidates.length).fill(null)
  const concurrency = Math.max(1, options.concurrency ?? 4)
  let next = 0
  const worker = async () => {
    while (next < candidates.length) {
      const i = next++
      try {
        results[i] = await independentZapQuote(reader, quoter, candidates[i].path, amountIn)
      } catch {
        results[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker))
  return results
}

/**
 * 從候選的估價中取出 Gateway 選的路徑（routePath）的估價與最佳估價。
 * 路徑不在候選中、或它的估價失敗時回傳問題；全部失敗代表無法獨立估價。
 */
export function assessZapRoute(
  routePath: string,
  candidates: readonly ZapCandidate[],
  quotes: readonly (bigint | null)[]
): { routeQuote: bigint | null; best: bigint | null; problems: string[] } {
  let best: bigint | null = null
  for (const q of quotes) if (q !== null && q > BigInt(0) && (best === null || q > best)) best = q
  const index = candidates.findIndex((c) => same(c.path, routePath))
  const routeQuote = index >= 0 ? quotes[index] ?? null : null
  const problems: string[] = []
  if (best === null) problems.push(t("無法以鏈上 QuoterV2 獨立估價（RPC 暫時無法連線，或沒有任何路徑有流動性）"))
  else if (index < 0) problems.push(t("報價的路徑不在瀏覽器試算的候選路徑之中"))
  else if (routeQuote === null) problems.push(t("無法以鏈上 QuoterV2 估價報價選的路徑"))
  return { routeQuote, best, problems }
}
