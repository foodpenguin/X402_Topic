'use client'

/**
 * 原子化 Zap 入金（規格 v3 §14）：一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC，存入 Vault。
 * Gateway 只提供唯讀的試算報價；交易由你的錢包送出。產出低於「最少收到」或超過期限時整筆失敗，資金不動。
 * Vault 仍只持有 USDC（D9）。測試網的池子價格是任意的，報價只是試算。
 */
import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Repeat } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import { fetchZapQuote, type ZapQuote, type ZapToken } from '@/libs/api/funds'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { DEPOSIT_ROUTER_ABI, ERC20_ABI, withErrors } from '@/libs/contracts'
import { formatUnitsExact, formatUsdc } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useNowSec } from '@/libs/hooks/useNow'
import { useZapConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, verifyDeployment } from '@/libs/onchain'
import { parseDecimalInput } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`

const STEPS = [
  { key: 'check', label: '核對 Router、報價與期限' },
  { key: 'approve', label: '授權 Router 動用代幣（ETH 不需要）' },
  { key: 'send', label: '送出 zapAndDeposit 交易' },
  { key: 'sync', label: 'Gateway 入帳' },
]

const SLIPPAGES = [30, 50, 100, 300]
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export default function ZapDeposit() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  // 報價倒數需要每秒更新（主控台的共用時鐘每 30 秒才更新一次）
  const now = useNowSec(1_000)
  const enabledInMeta = c.meta?.features.zap?.destination === true
  const configQuery = useZapConfig(c.scope, enabledInMeta)
  const cfg = configQuery.view.state === 'ready' ? configQuery.view.data : null
  const side = cfg?.destination ?? null
  const tokens = useMemo(() => (side ? side.tokens.filter((t) => !same(t.address, side.usdc)) : []), [side])

  const [token, setToken] = useState<ZapToken | null>(null)
  const [amountText, setAmountText] = useState('')
  const [slippage, setSlippage] = useState<number | null>(null)
  const [quote, setQuote] = useState<ZapQuote | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)
  const [quoting, setQuoting] = useState(false)

  useEffect(() => {
    if (!token && tokens.length > 0) setToken(tokens[0])
  }, [tokens, token])
  useEffect(() => {
    if (cfg && slippage === null) setSlippage(cfg.defaultSlippageBps)
  }, [cfg, slippage])
  // 條件改變時舊報價失效
  useEffect(() => {
    setQuote(null)
    setQuoteError(null)
  }, [token, amountText, slippage])

  const amountIn = token ? parseDecimalInput(amountText, token.decimals) : null
  const amountError = amountText.trim() !== '' && (amountIn === null || amountIn <= BigInt(0)) ? `請輸入大於 0 的數量，小數最多 ${token?.decimals ?? 18} 位。` : null
  const expired = quote !== null && quote.deadline <= now

  const getQuote = async () => {
    if (!side || !token || amountIn === null || slippage === null) return
    setQuoting(true)
    setQuoteError(null)
    try {
      const q = await fetchZapQuote({ chainId: side.chainId, tokenIn: token.native ? 'ETH' : token.address, amountIn: amountIn.toString(), slippageBps: slippage })
      setQuote(q)
    } catch (error) {
      setQuoteError(describeApiError(toApiError(error)))
    } finally {
      setQuoting(false)
    }
  }

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !side || !quote || !token) throw new FlowError('請先取得報價。')
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      await ctx.step('check', async () => {
        if (side.chainId !== meta.chainId || quote.chainId !== meta.chainId) throw new FlowError('Zap 設定的鏈與目前的部署不同。')
        if (!same(quote.router, side.router)) throw new FlowError('報價中的 Router 與設定不同，沒有送出交易。')
        const { usdc } = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { router: side.router })
        if (!same(side.usdc, usdc)) throw new FlowError('Zap 設定的 USDC 與 Vault 的不同。')
        if (quote.deadline <= Math.floor(Date.now() / 1000)) throw new FlowError('報價已過期，請重新取得報價。')
        if (!same(quote.tokenIn, token.native ? '0x0000000000000000000000000000000000000000' : token.address)) throw new FlowError('報價的輸入代幣與選擇的不同。')
        if (quote.swaps.some((s) => s.amountIn !== quote.amountIn) || quote.amountIn !== (amountIn ?? BigInt(0)).toString()) {
          throw new FlowError('報價的數量與輸入的不同，請重新取得報價。')
        }
      })
      await ctx.step('approve', async () => {
        if (!quote.approval) {
          ctx.detail('approve', 'ETH 輸入不需要授權')
          return
        }
        const a = quote.approval
        if (!same(a.spender, side.router) || !same(a.token, quote.tokenIn)) throw new FlowError('報價要求的授權對象與 Router 不符。')
        const need = BigInt(a.amount)
        const allowance = await session.publicClient.readContract({ address: a.token as Address, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, a.spender as Address] })
        if (allowance >= need) {
          ctx.detail('approve', '已有足夠的授權，略過')
          return
        }
        const hash = await session.walletClient.writeContract({ account: session.account, chain: session.chain, address: a.token as Address, abi: ERC20_ABI, functionName: 'approve', args: [a.spender as Address, need] })
        ctx.tx('approve', hash)
        await waitForSuccess(session.publicClient, hash)
        ctx.detail('approve', `授權恰好 ${formatUnitsExact(need, token.decimals)} ${token.symbol}`)
      })
      const block = await ctx.step('send', async () => {
        const hash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: side.router as Address,
          abi: withErrors(DEPOSIT_ROUTER_ABI),
          functionName: 'zapAndDeposit',
          args: [
            quote.swaps.map((s) => ({ tokenIn: s.tokenIn as Address, amountIn: BigInt(s.amountIn), path: s.path as Address })),
            BigInt(quote.minUsdcOut),
            BigInt(quote.deadline),
            session.account,
          ],
          value: BigInt(quote.value),
        })
        ctx.tx('send', hash)
        const { blockNumber } = await waitForSuccess(session.publicClient, hash)
        return blockNumber
      })
      ctx.mark('sync', 'active', '等待區塊達到 safe finality…')
      const synced = await waitForIndexer(block, 300_000)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? '已計入可用餘額' : '交易已生效；區塊達到 safe finality 後會自動入帳。')
      if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
      setAmountText('')
    })

  if (c.env.status === 'ready' && !enabledInMeta) {
    return <div className="card card-body text-sm text-text-muted">此部署未啟用同鏈 Zap。可改用錢包入金。</div>
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="zap-deposit">
        <div className="card-header">
          <h2 id="zap-deposit" className="card-title">
            用其他代幣入金
          </h2>
          <span className="flex items-center gap-1 text-xs text-text-muted">
            <Repeat size={13} aria-hidden />
            Uniswap v3 → USDC → Vault
          </span>
        </div>
        <div className="card-body space-y-5">
          {gate.notice}
          {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
          {side && (
            <>
              <div className="space-y-1.5">
                <p className="label">代幣</p>
                <div className="segmented" role="group" aria-label="輸入代幣">
                  {tokens.map((t) => (
                    <button key={t.address + t.symbol} type="button" aria-pressed={token?.symbol === t.symbol} onClick={() => setToken(t)} disabled={flow.busy}>
                      {t.symbol}
                      {t.test && <span className="ml-1 text-2xs text-text-muted">測試</span>}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="zap-amount" className="label">
                  數量
                </label>
                <div className={`flex items-center rounded-lg border bg-surface focus-within:border-ink ${amountError ? 'border-red-300' : 'border-line-strong'}`}>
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
              </div>
              <div className="space-y-1.5">
                <p className="label">滑價上限</p>
                <div className="segmented" role="group" aria-label="滑價上限">
                  {SLIPPAGES.filter((bps) => !cfg || bps <= cfg.maxSlippageBps).map((bps) => (
                    <button key={bps} type="button" aria-pressed={slippage === bps} onClick={() => setSlippage(bps)} disabled={flow.busy}>
                      {(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%
                    </button>
                  ))}
                </div>
              </div>

              {quote ? (
                <dl className="space-y-1.5 rounded-lg bg-surface-subtle px-4 py-3 text-sm">
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">試算可得</dt>
                    <dd className="tabular-nums text-ink">{formatUsdc(quote.amountOut)} USDC</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">最少收到（低於即整筆失敗）</dt>
                    <dd className="font-semibold tabular-nums text-ink">{formatUsdc(quote.minUsdcOut)} USDC</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">路徑</dt>
                    <dd className="text-xs text-text-secondary">{quote.route.fees.length === 0 ? '不需換幣' : `${quote.route.fees.length} 跳 · 費率 ${quote.route.fees.map((f) => `${f / 10000}%`).join(' / ')}`}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-text-secondary">報價有效</dt>
                    <dd className={`text-xs ${expired ? 'text-red-700' : 'text-text-secondary'}`}>{expired ? '已過期，請重新報價' : `${Math.max(0, quote.deadline - now)} 秒`}</dd>
                  </div>
                </dl>
              ) : (
                quoteError && <p className="text-sm text-red-700">{quoteError}</p>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={getQuote}
                  disabled={!side.quotable || quoting || flow.busy || amountIn === null || amountIn <= BigInt(0)}
                >
                  {quoting ? '試算中…' : quote ? '重新報價' : '取得報價'}
                </button>
                <button type="button" className="btn-primary" onClick={submit} disabled={!gate.ok || flow.busy || !quote || expired}>
                  {flow.busy ? '處理中…' : '換成 USDC 並入金'}
                </button>
              </div>
              {!side.quotable && <p className="text-xs text-text-muted">此部署沒有設定報價合約，無法在介面上試算。</p>}
            </>
          )}
        </div>
      </section>
      <aside className="space-y-4">
        <div className="card card-body">
          <p className="mb-3 text-sm font-medium text-ink">進度</p>
          <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
        </div>
        <div className="card card-body space-y-2 text-xs text-text-secondary">
          <p className="font-medium text-ink">注意</p>
          <p>池子流動性不足時 Uniswap 只會部分成交，Router 會讓整筆交易失敗、不留下沒用掉的代幣；請改用較小的數量。</p>
          <p>測試網的池子價格是任意的，報價不代表市場價格。</p>
        </div>
      </aside>
    </div>
  )
}
