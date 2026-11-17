'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 原子化 Zap 入金（規格 v3 §14）：一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC，存入 Vault。
 * Gateway 只提供唯讀的試算報價；交易由你的錢包送出。產出低於「最少收到」或超過期限時整筆失敗，資金不動。
 * Vault 仍只持有 USDC（D9）。測試網的池子價格是任意的，報價只是試算。
 *
 * 表單與報價核對與跨鏈 Zap 共用（ZapFields.tsx）。沒有釘選 QuoterV2 時無法獨立核對，正式建置停用 Zap
 * （開發環境顯示並標明風險）。有釘選部署位址時，Router 必須等於釘選的 depositRouter（N-11）。
 */
import { useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Repeat } from 'lucide-react'
import { ZapFields, useZapForm } from '@/js/components/deposit/ZapFields'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { appConfig } from '@/libs/config'
import { DEPOSIT_ROUTER_ABI, ERC20_ABI, withErrors } from '@/libs/contracts'
import { routerPinProblems } from '@/libs/environment'
import { formatUnitsExact, formatUsdc } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useZapConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, verifyDeployment } from '@/libs/onchain'
import { signatureTimestamp } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'
import { sameAddress as same } from '@/libs/relay'

type Address = `0x${string}`

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與報價") },
  { key: 'approve', label: t("授權代幣") },
  { key: 'send', label: t("送出交易") },
  { key: 'sync', label: t("Gateway 入帳") },
]))

const PINNED_QUOTER = appConfig.deployment?.quoter ?? null
/** 沒有釘選 QuoterV2 時，正式建置停用 Zap：最少收到的金額無法獨立核對 */
const ZAP_LOCKED = PINNED_QUOTER === null && process.env.NODE_ENV === 'production'

export default function ZapDeposit() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  const enabledInMeta = c.meta?.features.zap?.destination === true
  const configQuery = useZapConfig(c.scope, enabledInMeta && !ZAP_LOCKED)
  const cfg = configQuery.view.state === 'ready' ? configQuery.view.data : null
  const side = cfg?.destination ?? null
  const router = appConfig.deployment?.depositRouter ?? side?.router ?? null
  const basePinProblems = useMemo(
    () => (side ? routerPinProblems(appConfig.deployment, { router: side.router, quoter: side.quoter }) : []),
    [side]
  )
  const zap = useZapForm({
    scope: c.scope,
    meta: c.meta,
    chainId: c.meta?.chainId ?? null,
    config: cfg,
    side,
    router,
    quoter: PINNED_QUOTER,
    pinnedWeth: appConfig.deployment?.weth ?? null,
    pinProblems: basePinProblems,
  })
  const { quote, token, decimals, pinProblems } = zap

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
        const checked = await zap.recheck(signatureTimestamp(meta, Date.now()))
        if (!same(checked.usdc, usdc)) throw new FlowError(t("Router 的 USDC 與 Vault 的不同，沒有送出交易。"))
        ctx.detail(
          'check',
          checked.independent !== null
            ? t("鏈上獨立估價 {0} USDC；最少收到 {1} USDC", formatUsdc(checked.independent.toString()), formatUsdc(quote.minUsdcOut))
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
      zap.setAmountText('')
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
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_16rem]">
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
          {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
          {side && (
            <ZapFields
              zap={zap}
              quotable={side.quotable}
              busy={flow.busy}
              quoterPinned={PINNED_QUOTER !== null}
              action={
                <TxActionButton status={flow.status} steps={flow.steps} celebrate="coin" onClick={submit} disabled={!gate.ok || flow.busy || !zap.quoteReady || pinProblems.length > 0}>
                  {t("換成 USDC 並入金")}</TxActionButton>
              }
            />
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
