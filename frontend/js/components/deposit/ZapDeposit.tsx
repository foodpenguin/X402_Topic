'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 原子化 Zap 入金（規格 v3 §14）：一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC，存入 Vault。
 * Gateway 只提供唯讀的試算報價；交易由你的錢包送出。產出低於「最少收到」或超過期限時整筆失敗，資金不動。
 * Vault 仍只持有 USDC（D9）。測試網的池子價格是任意的，報價只是試算。
 *
 * 報價在送出前於本地核對（libs/zap-validate.ts；FIX_PLAN F-1、N-6、N-7）：只接受一筆兌換、路徑只經過允許的代幣
 * 與費率、ETH 數量與授權金額恰好等於輸入、滑價等於你選的；「最少收到」另以釘選的 QuoterV2 在瀏覽器獨立估價核對。
 * 沒有釘選 QuoterV2 時無法獨立核對，正式建置停用 Zap（開發環境顯示並標明風險）。
 * 有釘選部署位址時，Router 必須等於釘選的 depositRouter（N-11）。畫面上的路徑由實際送出的 swaps[0].path 解碼。
 *
 * 不採信 /zap/config 的：WETH 與 USDC（改讀 Router 的 weth()／usdc()）、ERC-20 的小數位（改讀 decimals()）、
 * 預設滑價（只接受畫面上的固定選項）。最少收到另以整組候選路徑核對：瀏覽器自己估價直接路徑與經 WETH 的兩跳，
 * Gateway 選的路徑不得比最佳候選少超過 0.5%。所有期限一律以 /meta 校正過的時鐘判斷。
 */
import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Repeat } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { fetchZapQuote, type ZapQuote, type ZapToken } from '@/libs/api/funds'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { appConfig } from '@/libs/config'
import { DEPOSIT_ROUTER_ABI, ERC20_ABI, withErrors } from '@/libs/contracts'
import { routerPinProblems } from '@/libs/environment'
import { formatUnitsExact, formatUsdc, shortAddress } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useConsole } from '@/libs/hooks/useConsole'
import { useNowSec } from '@/libs/hooks/useNow'
import { useZapConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { parseDecimalInput, signatureTimestamp } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'
import { sameAddress as same } from '@/libs/relay'
import {
  ZAP_SLIPPAGE_CHOICES,
  assessZapRoute,
  checkIndependentQuote,
  initialSlippageBps,
  quoteZapCandidates,
  validateZapQuote,
  zapCandidates,
  type ZapExpectation,
} from '@/libs/zap-validate'

type Address = `0x${string}`

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與報價") },
  { key: 'approve', label: t("授權代幣") },
  { key: 'send', label: t("送出交易") },
  { key: 'sync', label: t("Gateway 入帳") },
]))

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const PINNED_QUOTER = appConfig.deployment?.quoter ?? null
/** 沒有釘選 QuoterV2 時，正式建置停用 Zap：最少收到的金額無法獨立核對 */
const ZAP_LOCKED = PINNED_QUOTER === null && process.env.NODE_ENV === 'production'

interface QuoteCheck {
  /** 由 swaps[0].path 解碼的路徑；核對失敗時為 null */
  route: { tokens: string[]; fees: number[] } | null
  problems: string[]
  /** 釘選 QuoterV2 對報價路徑的獨立估價；沒有釘選或估價失敗時為 null */
  independent: bigint | null
  /** 瀏覽器試算的最佳候選路徑估價 */
  best: bigint | null
}

/** Router 在鏈上回報的 WETH 與 USDC（WETH 是路徑中段唯一允許的代幣） */
interface RouterTokens {
  weth: string
  usdc: string
}

/**
 * 以釘選的 QuoterV2 估價整組候選路徑，核對報價路徑接近最佳候選、最少收到不低於獨立估價扣除滑價。
 * 沒有釘選（只在開發環境）時只做報價內部一致性的檢查。
 */
async function independentCheck(
  chainId: number,
  quote: ZapQuote,
  expected: ZapExpectation
): Promise<{ independent: bigint | null; best: bigint | null; problems: string[] }> {
  const minUsdcOut = BigInt(quote.minUsdcOut)
  const amountOut = BigInt(quote.amountOut)
  if (!PINNED_QUOTER) {
    return { independent: null, best: null, problems: checkIndependentQuote({ minUsdcOut, amountOut, independent: amountOut, slippageBps: expected.slippageBps }) }
  }
  const start = expected.tokenIn ?? expected.weth
  const candidates = zapCandidates(start, expected.usdc, expected.weth)
  const quotes = await quoteZapCandidates(readClient(chainId), PINNED_QUOTER, candidates, expected.amountIn)
  const assessed = assessZapRoute(quote.swaps[0].path, candidates, quotes)
  if (assessed.problems.length > 0 || assessed.routeQuote === null) return { independent: null, best: assessed.best, problems: assessed.problems }
  return {
    independent: assessed.routeQuote,
    best: assessed.best,
    problems: checkIndependentQuote({ minUsdcOut, amountOut, independent: assessed.routeQuote, slippageBps: expected.slippageBps, best: assessed.best }),
  }
}

export default function ZapDeposit() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  // 報價倒數需要每秒更新（主控台的共用時鐘每 30 秒才更新一次）
  const now = useNowSec(1_000)
  const enabledInMeta = c.meta?.features.zap?.destination === true
  const configQuery = useZapConfig(c.scope, enabledInMeta && !ZAP_LOCKED)
  const cfg = configQuery.view.state === 'ready' ? configQuery.view.data : null
  const side = cfg?.destination ?? null
  const router = appConfig.deployment?.depositRouter ?? side?.router ?? null
  const chainId = c.meta?.chainId ?? null
  // WETH 與 USDC 以 Router 自己的 weth()／usdc() 為準（有釘選時 Router 就是釘選值）
  const routerTokens = useChainRead<RouterTokens>(
    c.scope && router && chainId ? queryKeys.chainPublic(c.scope, `zap-router:${router.toLowerCase()}`) : null,
    async () => {
      const reader = readClient(chainId as number)
      const [weth, usdc] = await Promise.all([
        reader.readContract({ address: router as Address, abi: DEPOSIT_ROUTER_ABI, functionName: 'weth' }),
        reader.readContract({ address: router as Address, abi: DEPOSIT_ROUTER_ABI, functionName: 'usdc' }),
      ])
      return { weth, usdc }
    }
  )
  const verified = routerTokens.view.state === 'ready' ? routerTokens.view.data : null
  const tokens = useMemo(() => (side ? side.tokens.filter((t) => !same(t.address, verified?.usdc ?? side.usdc)) : []), [side, verified])
  // 有釘選時，Router 與 Quoter 必須等於釘選值；WETH／USDC 與 Router 的鏈上值不同時也停用
  const pinProblems = useMemo(() => {
    if (!side) return []
    const problems = routerPinProblems(appConfig.deployment, { router: side.router, quoter: side.quoter })
    if (verified) {
      if (same(verified.weth, ZERO_ADDRESS)) problems.push(t("Router 沒有設定 WETH，此部署不提供 Zap"))
      if (!same(side.weth, verified.weth)) problems.push(t("Gateway 回報的 WETH 與 Router 在鏈上的不同"))
      if (!same(side.usdc, verified.usdc)) problems.push(t("Gateway 回報的 USDC 與 Router 在鏈上的不同"))
      const pinnedWeth = appConfig.deployment?.weth ?? null
      if (pinnedWeth && !same(pinnedWeth, verified.weth)) problems.push(t("Router 在鏈上的 WETH 與建置時釘選的不同"))
    }
    return problems
  }, [side, verified])
  const slippageChoices = useMemo(() => {
    const allowed = cfg ? ZAP_SLIPPAGE_CHOICES.filter((bps) => bps <= cfg.maxSlippageBps) : ZAP_SLIPPAGE_CHOICES
    return allowed.length > 0 ? allowed : ZAP_SLIPPAGE_CHOICES
  }, [cfg])

  const [token, setToken] = useState<ZapToken | null>(null)
  const [amountText, setAmountText] = useState('')
  const [slippage, setSlippage] = useState<number | null>(null)
  const [quote, setQuote] = useState<ZapQuote | null>(null)
  const [check, setCheck] = useState<QuoteCheck | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [quoting, setQuoting] = useState(false)

  useEffect(() => {
    if (!token && tokens.length > 0) setToken(tokens[0])
  }, [tokens, token])
  useEffect(() => {
    // Gateway 的預設值沒有上下限：只在它是畫面上的固定選項時才採用
    if (cfg && slippage === null) setSlippage(initialSlippageBps(cfg.defaultSlippageBps, slippageChoices))
  }, [cfg, slippage, slippageChoices])
  // 條件改變時舊報價失效
  useEffect(() => {
    setQuote(null)
    setCheck(null)
    setQuoteError(null)
  }, [token, amountText, slippage])

  // 小數位以鏈上的 decimals() 為準（ETH 為 18），不採信 /zap/config
  const tokenDecimals = useChainRead<number>(
    c.scope && chainId && token && !token.native ? queryKeys.chainPublic(c.scope, `decimals:${token.address.toLowerCase()}`) : null,
    async () => {
      const value = await readClient(chainId as number).readContract({ address: token?.address as Address, abi: ERC20_ABI, functionName: 'decimals' })
      return Number(value)
    }
  )
  const decimals = token?.native ? 18 : tokenDecimals.view.state === 'ready' ? tokenDecimals.view.data : null
  const decimalsValid = decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36
  const amountIn = token && decimalsValid ? parseDecimalInput(amountText, decimals as number) : null
  const amountError =
    amountText.trim() !== '' && decimalsValid && (amountIn === null || amountIn <= BigInt(0)) ? t("請輸入大於 0 的數量，小數最多 {0} 位。", decimals) : null
  // 報價期限以鏈上時間為準：用 /meta 的 serverTime 校正本機時鐘（now 每秒更新）
  const chainNow = signatureTimestamp(c.meta, now * 1000)
  const expired = quote !== null && quote.deadline <= chainNow

  const expectation = (nowSec: number): ZapExpectation | null => {
    if (!c.meta || !side || !token || !router || !verified || amountIn === null || slippage === null) return null
    return {
      chainId: c.meta.chainId,
      router,
      usdc: verified.usdc,
      weth: verified.weth,
      tokenIn: token.native ? null : token.address,
      amountIn,
      slippageBps: slippage,
      nowSec,
    }
  }

  const getQuote = async () => {
    if (!side || !token || amountIn === null || slippage === null || !c.meta) return
    setQuoting(true)
    setQuoteError(null)
    try {
      const q = await fetchZapQuote({ chainId: side.chainId, tokenIn: token.native ? 'ETH' : token.address, amountIn: amountIn.toString(), slippageBps: slippage })
      const expected = expectation(signatureTimestamp(c.meta, Date.now()))
      const result = expected ? validateZapQuote(q, expected) : { ok: false as const, problems: [t("報價條件尚未就緒（Router 的 WETH／USDC 尚未讀到）")] }
      if (!result.ok || !expected) {
        setCheck({ route: null, problems: result.ok ? [] : result.problems, independent: null, best: null })
      } else {
        const independent = await independentCheck(c.meta.chainId, q, expected)
        setCheck({ route: result.route, problems: independent.problems, independent: independent.independent, best: independent.best })
      }
      setQuote(q)
    } catch (error) {
      setQuoteError(describeApiError(toApiError(error)))
    } finally {
      setQuoting(false)
    }
  }

  // 只有等於鏈上讀到的地址才標成 WETH／USDC；其他地址只標你選的代幣，否則顯示地址
  const symbolOf = (address: string): string => {
    if (verified && same(address, verified.weth)) return 'WETH'
    if (verified && same(address, verified.usdc)) return 'USDC'
    if (token && !token.native && same(address, token.address)) return token.symbol
    return shortAddress(address) ?? address
  }

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !side || !quote || !token || !router) throw new FlowError(t("請先取得報價。"))
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      await ctx.step('check', async () => {
        if (side.chainId !== meta.chainId || quote.chainId !== meta.chainId) throw new FlowError(t("Zap 設定的鏈與目前的部署不同。"))
        if (pinProblems.length > 0) throw new FlowError(t("{0}，沒有送出交易。", pinProblems.join(t("；"))))
        if (!same(side.router, router)) throw new FlowError(t("Zap 設定的 Router 與應使用的 Router 不同，沒有送出交易。"))
        const { usdc } = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { router })
        if (!same(side.usdc, usdc)) throw new FlowError(t("Zap 設定的 USDC 與 Vault 的不同。"))
        const expected = expectation(signatureTimestamp(meta, Date.now()))
        if (!expected) throw new FlowError(t("報價條件尚未就緒。"))
        if (!same(expected.usdc, usdc)) throw new FlowError(t("Router 的 USDC 與 Vault 的不同，沒有送出交易。"))
        const result = validateZapQuote(quote, expected)
        if (!result.ok) throw new FlowError(t("報價沒有通過核對，沒有送出交易：{0}。", result.problems.join(t("；"))))
        // 送出前再以鏈上 QuoterV2 試算一次整組候選（價格可能在取得報價後改變）
        const independent = await independentCheck(meta.chainId, quote, expected)
        if (independent.problems.length > 0) throw new FlowError(t("報價沒有通過核對，沒有送出交易：{0}", independent.problems.join(t("；"))))
        ctx.detail(
          'check',
          independent.independent !== null
            ? t("鏈上獨立估價 {0} USDC；最少收到 {1} USDC", formatUsdc(independent.independent.toString()), formatUsdc(quote.minUsdcOut))
            : t("開發模式：沒有釘選的 QuoterV2，最少收到的金額未經獨立核對")
        )
      })
      await ctx.step('approve', async () => {
        if (!quote.approval) {
          ctx.detail('approve', t("ETH 輸入不需要授權"))
          return
        }
        // 授權的代幣、對象與金額已在核對步驟確認：代幣＝輸入代幣、對象＝Router、金額＝輸入數量（N-6）
        const a = quote.approval
        const need = BigInt(a.amount)
        const allowance = await session.publicClient.readContract({ address: a.token as Address, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, router as Address] })
        if (allowance >= need) {
          ctx.detail('approve', t("已有足夠的授權，略過"))
          return
        }
        const hash = await session.walletClient.writeContract({ account: session.account, chain: session.chain, address: a.token as Address, abi: ERC20_ABI, functionName: 'approve', args: [router as Address, need] })
        ctx.tx('approve', hash)
        await waitForSuccess(session.publicClient, hash)
        ctx.detail('approve', t("授權恰好 {0} {1}", formatUnitsExact(need, decimals ?? 18), token.symbol))
      })
      const block = await ctx.step('send', async () => {
        const swap = quote.swaps[0]
        const hash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: router as Address,
          abi: withErrors(DEPOSIT_ROUTER_ABI),
          functionName: 'zapAndDeposit',
          args: [[{ tokenIn: swap.tokenIn as Address, amountIn: BigInt(swap.amountIn), path: swap.path as Address }], BigInt(quote.minUsdcOut), BigInt(quote.deadline), session.account],
          value: token.native ? BigInt(quote.amountIn) : BigInt(0),
        })
        ctx.tx('send', hash)
        const { blockNumber } = await waitForSuccess(session.publicClient, hash)
        return blockNumber
      })
      ctx.mark('sync', 'active', t("等待區塊達到 safe finality…"))
      const synced = await waitForIndexer(block, 300_000)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? t("已計入可用餘額") : t("交易已生效；區塊達到 safe finality 後會自動入帳。"))
      if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
      setAmountText('')
    })

  if (ZAP_LOCKED) {
    return (
      <div className="card card-body text-sm text-text-muted">
        {t("此網站建置時沒有釘選 Uniswap QuoterV2（NEXT_PUBLIC_DEPLOYMENT 的 quoter），無法在瀏覽器獨立核對報價的最少收到金額，因此停用 Zap。可改用錢包入金或跨鏈入金。")}</div>
    )
  }

  if (c.env.status === 'ready' && !enabledInMeta) {
    return <div className="card card-body text-sm text-text-muted">{t("此部署未啟用同鏈 Zap。可改用錢包入金。")}</div>
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="zap-deposit">
        <div className="card-header">
          <h2 id="zap-deposit" className="card-title">
            {t("用其他代幣入金")}</h2>
          <span className="flex items-center gap-1 text-xs text-text-muted">
            <Repeat size={13} aria-hidden />
            Uniswap v3 → USDC → Vault
          </span>
        </div>
        <div className="card-body space-y-5">
          {gate.notice}
          {!PINNED_QUOTER && (
            <Notice tone="warning" title={t("開發模式：報價未經獨立核對")}>
              <p>{t("沒有釘選 QuoterV2，最少收到的金額只能與 Gateway 自己的試算比對；Gateway 被入侵時可被改成極低值。正式建置會停用 Zap。")}</p>
            </Notice>
          )}
          {pinProblems.length > 0 && (
            <Notice tone="error" title={t("Zap 設定與建置時釘選的不同，已停用")}>
              {pinProblems.map((problem) => (
                <p key={problem}>{problem}</p>
              ))}
            </Notice>
          )}
          {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
          {side && (
            <>
              <div className="space-y-1.5">
                <p className="label">{t("代幣")}</p>
                <div className="segmented" role="group" aria-label={t("輸入代幣")}>
                  {tokens.map((tk) => (
                    <button key={tk.address + tk.symbol} type="button" aria-pressed={token?.symbol === tk.symbol} onClick={() => setToken(tk)} disabled={flow.busy}>
                      {tk.symbol}
                      {tk.test && <span className="ml-1 text-2xs text-text-muted">{t("測試")}</span>}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="zap-amount" className="label">
                  {t("數量")}</label>
                <div className={`flex items-center rounded-t-xl border-b-[3px] bg-surface-muted focus-within:border-ember ${amountError ? 'border-red-600' : 'border-ink'}`}>
                  <input
                    id="zap-amount"
                    inputMode="decimal"
                    autoComplete="off"
                    className="min-w-0 flex-1 rounded-lg border-0 bg-transparent px-3 py-2.5 text-lg font-medium tabular-nums text-ink focus:ring-0"
                    placeholder="0.0"
                    value={amountText}
                    onChange={(e) => setAmountText(e.target.value.replace(/[^\d.]/g, ''))}
                    disabled={flow.busy}
                  />
                  <span className="px-3 text-sm text-text-muted">{token?.symbol}</span>
                </div>
                {amountError && <p className="text-xs text-red-700">{amountError}</p>}
                {token && !token.native && tokenDecimals.view.state === 'error' && <p className="text-xs text-red-700">{t("無法在鏈上讀取代幣的小數位，暫時不能試算。")}</p>}
                {token && !token.native && decimals !== null && !decimalsValid && <p className="text-xs text-red-700">{t("代幣回報的小數位不合理，不支援這個代幣。")}</p>}
                {routerTokens.view.state === 'error' && <p className="text-xs text-red-700">{t("無法在鏈上讀取 Router 的 WETH／USDC，暫時不能試算。")}</p>}
              </div>
              <div className="space-y-1.5">
                <p className="label">{t("滑價上限")}</p>
                <div className="segmented" role="group" aria-label={t("滑價上限")}>
                  {slippageChoices.map((bps) => (
                    <button key={bps} type="button" aria-pressed={slippage === bps} onClick={() => setSlippage(bps)} disabled={flow.busy}>
                      {(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%
                    </button>
                  ))}
                </div>
              </div>

              {quote ? (
                <dl className="space-y-1.5 rounded-[12px] bg-surface-subtle px-4 py-3 text-sm">
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">{t("試算可得")}</dt>
                    <dd className="tabular-nums text-ink">{formatUsdc(quote.amountOut)} USDC</dd>
                  </div>
                  {check?.independent !== null && check?.independent !== undefined && (
                    <div className="flex justify-between">
                      <dt className="text-text-secondary">{t("鏈上獨立估價")}</dt>
                      <dd className="tabular-nums text-ink">{formatUsdc(check.independent.toString())} USDC</dd>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">{t("最少收到")}</dt>
                    <dd className="font-semibold tabular-nums text-ink">{formatUsdc(quote.minUsdcOut)} USDC</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-text-secondary">{t("路徑")}</dt>
                    <dd className="text-right text-xs text-text-secondary">
                      {check?.route
                        ? t("{0} · 費率 {1}", check.route.tokens.map(symbolOf).join(' → '), check.route.fees.map((f) => `${f / 10000}%`).join(' / '))
                        : '—'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">{t("報價有效")}</dt>
                    <dd className={`text-xs ${expired ? 'text-red-700' : 'text-text-secondary'}`}>{expired ? t("已過期，請重新報價") : t("{0} 秒", Math.max(0, quote.deadline - chainNow))}</dd>
                  </div>
                  {check && check.problems.length > 0 && (
                    <div className="space-y-0.5 border-t-2 border-dashed border-line pt-2 text-xs text-red-700">
                      <p className="font-medium">{t("報價沒有通過核對，不能送出：")}</p>
                      {check.problems.map((problem) => (
                        <p key={problem}>{problem}</p>
                      ))}
                    </div>
                  )}
                </dl>
              ) : (
                quoteError && <p className="text-sm text-red-700">{quoteError}</p>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={getQuote}
                  disabled={!side.quotable || quoting || flow.busy || amountIn === null || amountIn <= BigInt(0) || pinProblems.length > 0}
                >
                  {quoting ? t("試算中…") : quote ? t("重新報價") : t("取得報價")}
                </button>
                <TxActionButton status={flow.status} steps={flow.steps} celebrate="coin" onClick={submit} disabled={!gate.ok || flow.busy || !quote || expired || !check || check.problems.length > 0 || pinProblems.length > 0}>
                  {t("換成 USDC 並入金")}</TxActionButton>
              </div>
              {!side.quotable && <p className="text-xs text-text-muted">{t("此部署沒有設定報價合約，無法在介面上試算。")}</p>}
            </>
          )}
        </div>
      </section>
      <aside className="space-y-4">
        <div className="card card-body">
          <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
          <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
        </div>
      </aside>
    </div>
  )
}
