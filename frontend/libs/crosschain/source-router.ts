import { t } from '@/libs/i18n'
/**
 * 經來源鏈 SourceRouter 的跨鏈入金（規格 v3 §13.2 免 gas 燒毀、§14 跨鏈 Zap）的核對。純函式，可直接以 node 測試。
 *
 * 燒毀的受益人、Circle 費用上限與 finality 由使用者的簽名或交易決定，送出後不能更改，所以送出前逐項核對 Gateway 提供的條件：
 *   - Router 要等於建置時釘選的值（N-11）：假 Router 一樣能回報真的 USDC 與 Solver。
 *   - Router 在鏈上回報的 USDC、TokenMessenger、目標 domain 與 Solver，要等於已通過核對的跨鏈設定。
 *   - finality 依使用者選的方式決定；Circle 費用上限不得超過燒毀金額的 0.25%（BURN_MAX_FEE_BPS），
 *     Gateway 被入侵時不能把上限調高來吃掉入金。
 */
import type { GaslessBurnConfig, ZapQuote } from '../api/funds'
import type { CrossChainMode } from '../api/types'
import { pinnedSource, type PinnedDeployment } from '../config'
import { BURN_TAG } from '../protocol'
import { sameAddress } from '../relay'
import { addressToBytes32 } from './index'

/** Circle 費用上限占燒毀金額的上限。Circle 目前的快速轉帳費率遠低於這個值；只用來擋下異常的報價。 */
export const BURN_MAX_FEE_BPS = 25

const FINALITY_FAST = 1000
const FINALITY_STANDARD = 2000

/** 依使用者選的入帳方式決定 finality（與 Solver／CCTP 的 1000、2000 相同，不採信 Gateway 的回報）。 */
export function finalityFor(mode: CrossChainMode): number {
  return mode === 'fast' ? FINALITY_FAST : FINALITY_STANDARD
}

/** 燒毀條件：amount 是實際（或最少）燒毀的金額。 */
export function burnTermsProblems(args: { amount: bigint; maxFee: bigint; minFinalityThreshold: number; mode: CrossChainMode }): string[] {
  const problems: string[] = []
  if (args.minFinalityThreshold !== finalityFor(args.mode)) problems.push(t("報價的 finality 與你選的入帳方式不同"))
  if (args.maxFee < BigInt(0) || args.maxFee >= args.amount) problems.push(t("Circle 費用上限不小於燒毀金額"))
  else if (args.maxFee * BigInt(10_000) > args.amount * BigInt(BURN_MAX_FEE_BPS)) {
    problems.push(t("Circle 費用上限超過燒毀金額的 {0}%", BURN_MAX_FEE_BPS / 100))
  }
  return problems
}

export interface BurnTarget {
  /** router：`/crosschain/config` 回報的這條來源鏈的 SourceRouter（舊版 Gateway 沒有時省略） */
  source: { chainId: number; usdc: string; tokenMessenger: string; router?: string | null }
  destination: { chainId: number; domain: number; solver: string }
}

/** 跨鏈設定有回報這條來源鏈的 SourceRouter 時，免 gas 與 Zap 設定的 Router 必須與它相同（同一個 Gateway 的兩份回應不一致就停用）。 */
export function routerMatchesSource(router: string, target: BurnTarget): string[] {
  const expected = target.source.router
  return expected && !sameAddress(router, expected) ? [t("Router 與跨鏈設定回報的這條來源鏈的 SourceRouter 不同")] : []
}

/** Gateway 的 `/gasless/config` 的 burn 必須與已通過核對的跨鏈設定一致。 */
export function gaslessBurnConfigProblems(config: GaslessBurnConfig, target: BurnTarget): string[] {
  const problems: string[] = [...routerMatchesSource(config.router, target)]
  if (config.chainId !== target.source.chainId) problems.push(t("免 gas 燒毀設定的鏈與來源鏈不同"))
  if (!sameAddress(config.usdc, target.source.usdc)) problems.push(t("免 gas 燒毀設定的 USDC 與來源鏈的不同"))
  if (config.destinationChainId !== target.destination.chainId) problems.push(t("免 gas 燒毀設定的目標鏈與目前的部署不同"))
  if (config.destinationDomain !== target.destination.domain) problems.push(t("免 gas 燒毀設定的目標 domain 與跨鏈設定不同"))
  if (!sameAddress(config.solver, target.destination.solver)) problems.push(t("免 gas 燒毀設定的 Solver 與跨鏈設定不同"))
  if (!sameAddress(config.nonceTag, BURN_TAG)) problems.push(t("Gateway 回報的 nonce 標籤與合約不同"))
  const domain = config.usdcDomain
  if (!domain || domain.chainId !== target.source.chainId || !sameAddress(domain.verifyingContract, target.source.usdc)) {
    problems.push(t("USDC 的簽名 domain 與來源鏈的 USDC 不符"))
  }
  return problems
}

/**
 * 有釘選時，Gateway 回報的這條來源鏈的 SourceRouter 與 QuoterV2 必須等於釘選值（逐條來源鏈比對）。
 * 沒有釘選時回傳空陣列（由畫面揭露信任 Gateway）。
 */
export function sourceRouterPinProblems(
  pin: PinnedDeployment | null,
  sourceChainId: number,
  reported: { router: string | null | undefined; quoter?: string | null }
): string[] {
  if (!pin) return []
  const pinned = pinnedSource(pin, sourceChainId)
  if (!pinned?.router) return [t("建置時沒有釘選這條來源鏈的 SourceRouter，無法核對 Gateway 回報的 Router")]
  const problems: string[] = []
  if (!sameAddress(reported.router, pinned.router)) problems.push(t("Gateway 回報的 SourceRouter 與建置時釘選的不同"))
  if (reported.quoter && pinned.quoter && !sameAddress(reported.quoter, pinned.quoter)) {
    problems.push(t("Gateway 回報的來源鏈 QuoterV2 與建置時釘選的不同"))
  }
  return problems
}

export interface SourceRouterOnChain {
  usdc: string
  tokenMessenger: string
  destinationDomain: number
  /** bytes32 形式 */
  destinationSolver: string
}

/** Router 在鏈上回報的設定必須指向來源鏈的 Circle 合約與目標鏈的 Solver：燒毀的款項只能鑄給它。 */
export function sourceRouterChainProblems(read: SourceRouterOnChain, target: BurnTarget): string[] {
  const problems: string[] = []
  if (!sameAddress(read.usdc, target.source.usdc)) problems.push(t("SourceRouter 的 USDC 與來源鏈的不同"))
  if (!sameAddress(read.tokenMessenger, target.source.tokenMessenger)) problems.push(t("SourceRouter 的 TokenMessenger 與來源鏈的不同"))
  if (read.destinationDomain !== target.destination.domain) problems.push(t("SourceRouter 的目標 domain 與跨鏈設定不同"))
  if (read.destinationSolver.toLowerCase() !== addressToBytes32(target.destination.solver).toLowerCase()) {
    problems.push(t("SourceRouter 的 Solver 與跨鏈設定不同"))
  }
  return problems
}

/** 跨鏈 Zap 報價裡與燒毀有關的欄位（兌換本身由 validateZapQuote 核對）。 */
export function zapBurnQuoteProblems(quote: ZapQuote, expected: { mode: CrossChainMode; destinationChainId: number }): string[] {
  if (!quote.burn) return [t("報價沒有燒毀條件")]
  const problems = burnTermsProblems({
    amount: BigInt(quote.minUsdcOut),
    maxFee: BigInt(quote.burn.maxFee),
    minFinalityThreshold: quote.burn.minFinalityThreshold,
    mode: expected.mode,
  })
  if (quote.burn.mode !== expected.mode.toUpperCase() && quote.burn.mode !== expected.mode) problems.push(t("報價的入帳方式與你選的不同"))
  if (quote.burn.destinationChainId !== expected.destinationChainId) problems.push(t("報價的目標鏈與目前的部署不同"))
  return problems
}
