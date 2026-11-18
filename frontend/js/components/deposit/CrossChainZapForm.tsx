'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 跨鏈 Zap（規格 v3 §14）：在來源鏈一筆交易把 ETH 或其他代幣經 Uniswap v3 換成 USDC，並經 SourceRouter 以 CCTP 燒毀，
 * 之後與一般跨鏈入金相同（§12）。Gateway 只提供唯讀報價；交易由你的錢包送出並付來源鏈的 gas。
 * 產出低於「最少收到」或超過期限時整筆失敗，資金不動。
 *
 * 燒毀金額是實際換得的 USDC，送出前無法確知；入帳下限以「最少收到」向 /crosschain/quote 試算。
 *
 * 報價核對與同鏈 Zap 共用（ZapFields.tsx），另核對燒毀條件（finality、Circle 費用上限、目標鏈）。
 * 一切以所選的來源鏈為準（多條來源鏈時 zap.sources[] 與釘選的 sources[] 各取同一條 chainId）：
 * 獨立估價用釘選的這條來源鏈的 QuoterV2，沒有釘選時正式建置停用。Router 必須等於釘選的這條來源鏈的 router，
 * 且它在鏈上指向來源鏈的 Circle 合約與目標鏈的 Solver；Solver 指向目前的 Vault。
 *
 * 交易一送出就交給跨鏈入金頁記下雜湊：之後任何一步失敗都能憑它接續，不會讓使用者誤以為沒送出。
 */
import { useEffect, useMemo } from 'react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { ZapFields, useZapForm } from '@/js/components/deposit/ZapFields'
import { depositText as text } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import { zapSourceFor } from '@/libs/api/funds'
import { sourceFeatureEnabled } from '@/libs/api/validate'
import type { CrossChainConfig, CrossChainMode, CrossChainSource } from '@/libs/api/types'
import { chainDisplayName, explorerUrl, isLocalChain } from '@/libs/chains'
import { appConfig, pinnedSource } from '@/libs/config'
import { ERC20_ABI, SOURCE_ROUTER_ABI, withErrors } from '@/libs/contracts'
import { randomSalt } from '@/libs/crosschain'
import { routerMatchesSource, sourceRouterPinProblems, zapBurnQuoteProblems, type BurnTarget } from '@/libs/crosschain/source-router'
import { verifySolver, verifySourceRouter, waitForBurn, type BurnHandlers } from '@/libs/crosschain/verify'
import { formatUnitsExact, formatUsdc } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useCrossChainQuote } from '@/libs/hooks/useCrossChain'
import { useZapConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError } from '@/libs/onchain'
import { signatureTimestamp } from '@/libs/protocol'
import { sameAddress as same } from '@/libs/relay'

type Address = `0x${string}`
type EnabledConfig = Extract<CrossChainConfig, { enabled: true }>

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約與報價") },
  { key: 'approve', label: t("授權代幣") },
  { key: 'send', label: t("送出換幣與燒毀交易") },
  { key: 'register', label: t("向 Gateway 登記入金") },
]))

export default function CrossChainZapForm({
  config,
  source,
  mode,
  handlers,
  onBusyChange,
}: {
  config: EnabledConfig
  source: CrossChainSource
  mode: CrossChainMode
  handlers: BurnHandlers
  onBusyChange: (busy: boolean) => void
}) {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const flow = useTxFlow(STEPS)
  // 這條來源鏈的釘選值：獨立估價用它的 QuoterV2，沒有時正式建置停用（最少收到的金額無法獨立核對）
  const pinned = pinnedSource(appConfig.deployment, source.chainId)
  const pinnedQuoter = pinned?.quoter ?? null
  const zapLocked = pinnedQuoter === null && process.env.NODE_ENV === 'production'
  // /meta 的 zap.sourceChainIds 為準（舊版 Gateway 只有布林值，代表第一條來源鏈）
  const zapFeature = c.meta?.features.zap ?? null
  const enabled = sourceFeatureEnabled(zapFeature?.source, zapFeature?.sourceChainIds, source.chainId, config.sources[0]?.chainId === source.chainId)
  const configQuery = useZapConfig(c.scope, enabled && !zapLocked)
  const cfg = configQuery.view.state === 'ready' ? configQuery.view.data : null
  // 只用這條來源鏈的那一筆（zap.sources[]；舊版 Gateway 的單一 source 也要 chainId 相符）
  const side = cfg ? zapSourceFor(cfg, source.chainId) : null
  const router = pinned?.router ?? side?.router ?? null
  const target: BurnTarget = useMemo(
    () => ({
      source: { chainId: source.chainId, usdc: source.usdc, tokenMessenger: source.tokenMessenger, router: source.sourceRouter },
      destination: { chainId: config.destination.chainId, domain: config.destination.domain, solver: config.destination.solver },
    }),
    [source, config]
  )
  const basePinProblems = useMemo(() => {
    if (!side) return []
    const problems = [
      ...sourceRouterPinProblems(appConfig.deployment, source.chainId, { router: side.router, quoter: side.quoter }),
      ...routerMatchesSource(side.router, target),
    ]
    if (side.chainId !== source.chainId) problems.push(t("Zap 設定的鏈與來源鏈不同"))
    if (!same(side.usdc, source.usdc)) problems.push(t("Zap 設定的 USDC 與來源鏈的不同"))
    return problems
  }, [side, source, target])
  const zap = useZapForm({
    scope: c.scope,
    meta: c.meta,
    chainId: source.chainId,
    config: cfg,
    side,
    router,
    quoter: pinnedQuoter,
    pinProblems: basePinProblems,
    mode,
    checkQuote: (q) => zapBurnQuoteProblems(q, { mode, destinationChainId: config.destination.chainId }),
  })
  const { quote, token, decimals, pinProblems } = zap

  // 入帳下限：燒毀金額至少是「最少收到」
  const floorQuery = useCrossChainQuote(quote ? c.scope : null, quote ? quote.minUsdcOut : null, mode, source.chainId)
  const floor = floorQuery.view.state === 'ready' && quote && floorQuery.view.data.amount === quote.minUsdcOut ? floorQuery.view.data : null
  const fronted = floor !== null && mode === 'solver' && floor.fronted.available
  const receive = floor ? (fronted ? floor.fronted.userAmount : floor.direct.userAmount) : null

  useEffect(() => onBusyChange(flow.busy), [flow.busy, onBusyChange])
  // 處理途中被卸載時，不能讓跨鏈入金頁一直停在「處理中」（交易送出後雜湊已交給跨鏈入金頁保存）
  useEffect(() => () => onBusyChange(false), [onBusyChange])

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !side || !quote || !quote.burn || !token || !router) throw new FlowError(t("請先取得報價。"))
      const meta = c.env.meta
      const burn = quote.burn
      const session = await getSession(source.chainId)
      await ctx.step('check', async () => {
        if (pinProblems.length > 0) throw new FlowError(t("{0}，沒有送出交易。", pinProblems.join(t("；"))))
        if (!same(side.router, router)) throw new FlowError(t("Zap 設定的 Router 與應使用的 Router 不同，沒有送出交易。"))
        // 彼此獨立的鏈上讀取同時進行；任何一項不符都不送出
        const [solver, , checked] = await Promise.all([
          isLocalChain(config.destination.chainId)
            ? Promise.resolve('ok' as const)
            : verifySolver({ destinationChainId: config.destination.chainId, solver: config.destination.solver, vault: meta.deployment.contracts.vault }),
          verifySourceRouter(session.publicClient, router, target),
          zap.recheck(signatureTimestamp(meta, Date.now())),
        ])
        if (solver !== 'ok') throw new FlowError(solver === 'mismatch' ? text.solverMismatch : text.solverUnverified)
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
      const minedHash = await ctx.step('send', async () => {
        const swap = quote.swaps[0]
        const hash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: router as Address,
          abi: withErrors(SOURCE_ROUTER_ABI),
          functionName: 'zapAndBurn',
          args: [
            [{ tokenIn: swap.tokenIn as Address, amountIn: BigInt(swap.amountIn), path: swap.path as Address }],
            BigInt(quote.minUsdcOut),
            BigInt(quote.deadline),
            // 受益人固定為目前連線的地址，寫在燒毀訊息裡，之後沒有人能更改
            { beneficiary: session.account, salt: randomSalt(), maxFee: BigInt(burn.maxFee), minFinalityThreshold: burn.minFinalityThreshold },
          ],
          value: token.native ? BigInt(quote.amountIn) : BigInt(0),
        })
        // 交易已送出：先記下雜湊，之後任何一步失敗都能憑它接續
        handlers.onBroadcast(hash, source.chainId)
        ctx.tx('send', hash)
        let receipt
        try {
          receipt = await waitForBurn(session.publicClient, hash)
        } catch {
          // RPC 中斷或等待逾時：結果未知，不能當成失敗；憑雜湊向 Gateway 登記，查不到時畫面提供重試
          ctx.detail('send', t("等不到收據，結果還不確定；改由 Gateway 查詢這筆交易。"))
          return hash as string
        }
        if (receipt.status === 'replaced') {
          handlers.onCancelled()
          throw new FlowError(text.txReplaced)
        }
        if (receipt.status === 'reverted') {
          handlers.onCancelled()
          throw new FlowError(t("交易已上鏈但執行失敗（revert），資金沒有變動。可能是價格變動使產出低於「最少收到」，請重新報價。"))
        }
        if (receipt.txHash !== hash) ctx.tx('send', receipt.txHash)
        return receipt.txHash
      })
      // 交易已送出，資金已經離開錢包：清掉輸入，避免誤以為沒送出而再入金一次
      zap.setAmountText('')
      await ctx.step('register', async () => {
        const result = await handlers.onBurned(minedHash, source.chainId)
        if (!result.ok) throw new FlowError(t("燒毀已上鏈，但 Gateway 還沒登記這筆入金：{0}。款項不會遺失，可在下方重試登記或自行入帳。", result.message))
      })
    })

  if (zapLocked) {
    return <p className="text-sm text-text-muted">{t("建置時沒有釘選 {0} 的 QuoterV2（sources[].quoter），無法核對報價，已停用這條來源鏈的跨鏈 Zap；可改用錢包燒毀或免 gas。", chainDisplayName(source.chainId))}</p>
  }
  if (c.env.status === 'ready' && !enabled) return <p className="text-sm text-text-muted">{t("{0} 沒有啟用跨鏈 Zap。可改用錢包燒毀。", chainDisplayName(source.chainId))}</p>

  return (
    <div className="space-y-5">
      {!gate.ok && gate.notice}
      {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
      <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
      {configQuery.view.state === 'ready' && !side && <p className="text-sm text-text-muted">{t("{0} 沒有啟用跨鏈 Zap。可改用錢包燒毀。", chainDisplayName(source.chainId))}</p>}
      {side && (
        <>
          <ZapFields
            zap={zap}
            quotable={side.quotable}
            busy={flow.busy}
            quoterPinned={pinnedQuoter !== null}
            action={
              <TxActionButton wide className="btn-primary whitespace-normal" status={flow.status} steps={flow.steps} onClick={submit} disabled={!gate.ok || flow.busy || !zap.quoteReady || pinProblems.length > 0}>
                {t("換成 USDC 並跨鏈入金")}</TxActionButton>
            }
          >
            {quote?.burn && (
              <div className="flex justify-between gap-4">
                <dt className="text-text-secondary">{t("Circle 費用上限")}</dt>
                <dd className="tabular-nums text-ink">{formatUsdc(quote.burn.maxFee)} USDC</dd>
              </div>
            )}
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{!floor ? t("預估最少入帳") : fronted ? t("預估最少入帳（Solver 墊付）") : t("預估最少入帳（Circle 證明後）")}</dt>
              <dd className="font-semibold tabular-nums text-ink">{receive ? `${formatUsdc(receive)} USDC` : '—'}</dd>
            </div>
            {floor && mode === 'solver' && !floor.fronted.available && (
              <p className="text-xs text-amber-900">{text.frontUnavailable(floor.fronted.reason ? text.reasonLabel[floor.fronted.reason] ?? floor.fronted.reason : '—')}</p>
            )}
            {floorQuery.view.state === 'error' && <p className="text-xs text-red-700">{describeApiError(floorQuery.view.error)}</p>}
          </ZapFields>
          <p className="text-xs text-text-muted">{t("需要 {0} 的 ETH 付 gas。入帳金額依「最少收到」試算，實際以成交為準。", chainDisplayName(source.chainId))}</p>
          {flow.status !== 'idle' && <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={explorerUrl(source.chainId)} />}
        </>
      )}
    </div>
  )
}
