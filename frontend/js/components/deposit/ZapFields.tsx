'use client'
import { t } from '@/libs/i18n'

/**
 * 同鏈與跨鏈 Zap 共用的表單狀態與欄位（規格 v3 §14）。
 *
 * 報價在送出前於本地核對（libs/zap-validate.ts；FIX_PLAN F-1、N-6、N-7）：只接受一筆兌換、路徑只經過允許的代幣
 * 與費率、ETH 數量與授權金額恰好等於輸入、滑價等於你選的；「最少收到」另以釘選的 QuoterV2 在瀏覽器獨立估價核對。
 * 畫面上的路徑由實際送出的 swaps[0].path 解碼。
 *
 * 不採信 /zap/config 的：WETH 與 USDC（改讀 Router 的 weth()／usdc()）、ERC-20 的小數位（改讀 decimals()）、
 * 預設滑價（只接受畫面上的固定選項）。最少收到另以整組候選路徑核對：瀏覽器自己估價直接路徑與經 WETH 的兩跳，
 * Gateway 選的路徑不得比最佳候選少超過 0.5%。所有期限一律以 /meta 校正過的時鐘判斷。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Notice from '@/js/components/status/Notice'
import { fetchZapQuote, type ZapConfig, type ZapQuote, type ZapSide, type ZapToken } from '@/libs/api/funds'
import { describeApiError, toApiError } from '@/libs/api/errors'
import type { Meta } from '@/libs/api/types'
import { DEPOSIT_ROUTER_ABI, ERC20_ABI } from '@/libs/contracts'
import { formatUsdc, shortAddress } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useNowSec } from '@/libs/hooks/useNow'
import { FlowError, readClient } from '@/libs/onchain'
import { parseDecimalInput, signatureTimestamp } from '@/libs/protocol'
import { queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { sameAddress as same } from '@/libs/relay'
import {
  ZAP_SLIPPAGE_CHOICES,
  independentZapCheck,
  initialSlippageBps,
  validateZapQuote,
  type ZapExpectation,
} from '@/libs/zap-validate'

type Address = `0x${string}`

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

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

export function useZapForm(args: {
  scope: DeploymentScope | null
  meta: Meta | null
  /** Zap 所在的鏈（同鏈為目標鏈，跨鏈為來源鏈） */
  chainId: number | null
  config: ZapConfig | null
  side: ZapSide | null
  /** 要送出交易的 Router：有釘選時就是釘選值 */
  router: string | null
  /** 釘選的 QuoterV2；沒有時無法獨立核對 */
  quoter: string | null
  /** 釘選的 WETH（只有同鏈有這個設定） */
  pinnedWeth?: string | null
  /** Router 與 Quoter 和釘選值比對的結果（呼叫端已 memo） */
  pinProblems: string[]
  /** 跨鏈 Zap：查詢 /zap/quote 時的入帳方式；改變時舊報價失效 */
  mode?: 'solver' | 'fast'
  /** 報價裡其他欄位的核對（跨鏈 Zap 的燒毀條件） */
  checkQuote?: (quote: ZapQuote) => string[]
}) {
  const { scope, meta, chainId, config: cfg, side, router, quoter, pinnedWeth = null, mode, checkQuote } = args
  // 報價倒數需要每秒更新（主控台的共用時鐘每 30 秒才更新一次）
  const now = useNowSec(1_000)
  // WETH 與 USDC 以 Router 自己的 weth()／usdc() 為準（有釘選時 Router 就是釘選值）
  const routerTokens = useChainRead<RouterTokens>(
    scope && router && chainId ? queryKeys.chainPublic(scope, `zap-router:${chainId}:${router.toLowerCase()}`) : null,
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
  const tokens = useMemo(() => (side ? side.tokens.filter((tk) => !same(tk.address, verified?.usdc ?? side.usdc)) : []), [side, verified])
  // 有釘選時，Router 與 Quoter 必須等於釘選值；WETH／USDC 與 Router 的鏈上值不同時也停用
  const pinProblems = useMemo(() => {
    if (!side) return []
    const problems = [...args.pinProblems]
    if (verified) {
      if (same(verified.weth, ZERO_ADDRESS)) problems.push(t("Router 沒有設定 WETH，此部署不提供 Zap"))
      if (!same(side.weth, verified.weth)) problems.push(t("Gateway 回報的 WETH 與 Router 在鏈上的不同"))
      if (!same(side.usdc, verified.usdc)) problems.push(t("Gateway 回報的 USDC 與 Router 在鏈上的不同"))
      if (pinnedWeth && !same(pinnedWeth, verified.weth)) problems.push(t("Router 在鏈上的 WETH 與建置時釘選的不同"))
    }
    return problems
  }, [side, verified, args.pinProblems, pinnedWeth])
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
  // 每次條件改變或重新報價就加一：回應回來時已不是最新的請求就丟掉，免得以舊條件核對過的報價顯示為可送出
  const quoteSeq = useRef(0)

  useEffect(() => {
    if (!token && tokens.length > 0) setToken(tokens[0])
  }, [tokens, token])
  useEffect(() => {
    // Gateway 的預設值沒有上下限：只在它是畫面上的固定選項時才採用
    if (cfg && slippage === null) setSlippage(initialSlippageBps(cfg.defaultSlippageBps, slippageChoices))
  }, [cfg, slippage, slippageChoices])
  // 條件改變時舊報價失效
  useEffect(() => {
    quoteSeq.current++
    setQuote(null)
    setCheck(null)
    setQuoteError(null)
    setQuoting(false)
  }, [token, amountText, slippage, mode])

  // 小數位以鏈上的 decimals() 為準（ETH 為 18），不採信 /zap/config
  const tokenDecimals = useChainRead<number>(
    scope && chainId && token && !token.native ? queryKeys.chainPublic(scope, `decimals:${chainId}:${token.address.toLowerCase()}`) : null,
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
  const chainNow = signatureTimestamp(meta, now * 1000)
  const expired = quote !== null && quote.deadline <= chainNow

  const expectation = (nowSec: number): ZapExpectation | null => {
    if (!chainId || !side || !token || !router || !verified || amountIn === null || slippage === null) return null
    return {
      chainId,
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
    if (!side || !token || amountIn === null || slippage === null || !meta) return
    const seq = ++quoteSeq.current
    const current = () => seq === quoteSeq.current
    setQuoting(true)
    setQuoteError(null)
    try {
      const q = await fetchZapQuote({ chainId: side.chainId, tokenIn: token.native ? 'ETH' : token.address, amountIn: amountIn.toString(), slippageBps: slippage, mode })
      if (!current()) return
      const expected = expectation(signatureTimestamp(meta, Date.now()))
      const result = expected ? validateZapQuote(q, expected) : { ok: false as const, problems: [t("報價條件尚未就緒（Router 的 WETH／USDC 尚未讀到）")] }
      const extra = checkQuote ? checkQuote(q) : []
      let next: QuoteCheck
      if (!result.ok || !expected) {
        next = { route: null, problems: [...(result.ok ? [] : result.problems), ...extra], independent: null, best: null }
      } else {
        const independent = await independentZapCheck(readClient(chainId as number), quoter, q, expected)
        next = { route: result.route, problems: [...independent.problems, ...extra], independent: independent.independent, best: independent.best }
      }
      if (!current()) return
      setCheck(next)
      setQuote(q)
    } catch (error) {
      if (current()) setQuoteError(describeApiError(toApiError(error)))
    } finally {
      if (current()) setQuoting(false)
    }
  }

  /**
   * 送出前重新核對：報價內容，以及以鏈上 QuoterV2 再試算一次整組候選（價格可能在取得報價後改變）。
   * 不通過時拋出 FlowError。回傳獨立估價（沒有釘選時為 null）。
   */
  const recheck = async (nowSec: number): Promise<{ independent: bigint | null; usdc: string }> => {
    if (!quote) throw new FlowError(t("請先取得報價。"))
    const expected = expectation(nowSec)
    if (!expected) throw new FlowError(t("報價條件尚未就緒。"))
    const result = validateZapQuote(quote, expected)
    if (!result.ok) throw new FlowError(t("報價沒有通過核對，沒有送出交易：{0}。", result.problems.join(t("；"))))
    const extra = checkQuote ? checkQuote(quote) : []
    const independent = await independentZapCheck(readClient(chainId as number), quoter, quote, expected)
    const problems = [...independent.problems, ...extra]
    if (problems.length > 0) throw new FlowError(t("報價沒有通過核對，沒有送出交易：{0}", problems.join(t("；"))))
    return { independent: independent.independent, usdc: expected.usdc }
  }

  // 只有等於鏈上讀到的地址才標成 WETH／USDC；其他地址只標你選的代幣，否則顯示地址
  const symbolOf = (address: string): string => {
    if (verified && same(address, verified.weth)) return 'WETH'
    if (verified && same(address, verified.usdc)) return 'USDC'
    if (token && !token.native && same(address, token.address)) return token.symbol
    return shortAddress(address) ?? address
  }

  return {
    routerTokens,
    tokens,
    pinProblems,
    slippageChoices,
    token,
    setToken,
    amountText,
    setAmountText,
    slippage,
    setSlippage,
    quote,
    check,
    quoteError,
    quoting,
    tokenDecimals,
    decimals,
    decimalsValid,
    amountIn,
    amountError,
    chainNow,
    expired,
    getQuote,
    recheck,
    symbolOf,
    /** 報價存在、未過期且通過核對 */
    quoteReady: quote !== null && !expired && check !== null && check.problems.length === 0,
  }
}

export type ZapForm = ReturnType<typeof useZapForm>

/** 代幣、數量、滑價、報價明細與按鈕列。 */
export function ZapFields({
  zap,
  quotable,
  busy,
  quoterPinned,
  action,
  children,
}: {
  zap: ZapForm
  quotable: boolean
  busy: boolean
  /** 有釘選的 QuoterV2；沒有時顯示開發模式的提醒 */
  quoterPinned: boolean
  /** 送出按鈕 */
  action: ReactNode
  /** 報價明細下方的額外資訊（跨鏈 Zap 的入帳估計） */
  children?: ReactNode
}) {
  const { token, quote, check, amountError, decimals, tokenDecimals, routerTokens, pinProblems } = zap
  return (
    <>
      {!quoterPinned && (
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
      <div className="space-y-1.5">
        <p className="label">{t("代幣")}</p>
        <div className="segmented" role="group" aria-label={t("輸入代幣")}>
          {zap.tokens.map((tk) => (
            <button key={tk.address + tk.symbol} type="button" aria-pressed={token?.symbol === tk.symbol} onClick={() => zap.setToken(tk)} disabled={busy}>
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
            value={zap.amountText}
            onChange={(e) => zap.setAmountText(e.target.value.replace(/[^\d.]/g, ''))}
            disabled={busy}
          />
          <span className="px-3 text-sm text-text-muted">{token?.symbol}</span>
        </div>
        {amountError && <p className="text-xs text-red-700">{amountError}</p>}
        {token && !token.native && tokenDecimals.view.state === 'error' && <p className="text-xs text-red-700">{t("無法在鏈上讀取代幣的小數位，暫時不能試算。")}</p>}
        {token && !token.native && decimals !== null && !zap.decimalsValid && <p className="text-xs text-red-700">{t("代幣回報的小數位不合理，不支援這個代幣。")}</p>}
        {routerTokens.view.state === 'error' && <p className="text-xs text-red-700">{t("無法在鏈上讀取 Router 的 WETH／USDC，暫時不能試算。")}</p>}
      </div>
      <div className="space-y-1.5">
        <p className="label">{t("滑價上限")}</p>
        <div className="segmented" role="group" aria-label={t("滑價上限")}>
          {zap.slippageChoices.map((bps) => (
            <button key={bps} type="button" aria-pressed={zap.slippage === bps} onClick={() => zap.setSlippage(bps)} disabled={busy}>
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
                ? t("{0} · 費率 {1}", check.route.tokens.map(zap.symbolOf).join(' → '), check.route.fees.map((f) => `${f / 10000}%`).join(' / '))
                : '—'}
            </dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-text-secondary">{t("報價有效")}</dt>
            <dd className={`text-xs ${zap.expired ? 'text-red-700' : 'text-text-secondary'}`}>{zap.expired ? t("已過期，請重新報價") : t("{0} 秒", Math.max(0, quote.deadline - zap.chainNow))}</dd>
          </div>
          {children}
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
        zap.quoteError && <p className="text-sm text-red-700">{zap.quoteError}</p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn-secondary"
          onClick={zap.getQuote}
          disabled={!quotable || zap.quoting || busy || zap.amountIn === null || zap.amountIn <= BigInt(0) || pinProblems.length > 0}
        >
          {zap.quoting ? t("試算中…") : quote ? t("重新報價") : t("取得報價")}
        </button>
        {action}
      </div>
      {!quotable && <p className="text-xs text-text-muted">{t("此部署沒有設定報價合約，無法在介面上試算。")}</p>}
    </>
  )
}
