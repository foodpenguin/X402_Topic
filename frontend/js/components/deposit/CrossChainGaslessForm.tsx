'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 跨鏈的免 gas 入金（規格 v3 §13.2）：在來源鏈只簽 USDC 的 EIP-3009 ReceiveWithAuthorization，
 * 由沒有鏈上特權的代送者經 SourceRouter 送出；手續費從金額扣除，其餘以 CCTP 燒毀，之後與一般跨鏈入金相同（§12）。
 *
 * 簽名內容：from＝你、to＝SourceRouter、金額、有效期間，以及由「受益人、手續費、收款人、Circle 費用上限、finality、salt」
 * 算出的 nonce。代送者更改其中任何一項，Router 算出的 nonce 就不是你簽的，USDC 會拒絕。
 *
 * 簽名前核對：Router 等於釘選值（N-11），且它在鏈上指向來源鏈的 Circle 合約與目標鏈的 Solver；Solver 指向目前的 Vault；
 * USDC 的 domain 能重建鏈上的 DOMAIN_SEPARATOR；本機算的 nonce 與 Router 相同；finality 與 Circle 費用上限符合你選的方式。
 *
 * 送件後請求編號存入 sessionStorage：重新整理後接續追蹤，避免以為沒送出而再簽一次（兩份授權都會生效）。
 * 燒毀上鏈後交給跨鏈入金頁追蹤。代送失敗或 Gateway 停機時資金沒有變動；已簽的授權逾期失效。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Fuel } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import Notice from '@/js/components/status/Notice'
import AmountField from '@/js/components/tx/AmountField'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { depositText as text } from '@/lang/app'
import { describeApiError, isNotFound } from '@/libs/api/errors'
import { fetchRelayRequest, submitGaslessBurn, type RelayRequest } from '@/libs/api/funds'
import type { CrossChainConfig, CrossChainMode, CrossChainSource } from '@/libs/api/types'
import { chainDisplayName, explorerUrl, isLocalChain } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import { ERC20_ABI, SOURCE_ROUTER_ABI } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { burnTermsProblems, finalityFor, gaslessBurnConfigProblems, sourceRouterPinProblems, type BurnTarget } from '@/libs/crosschain/source-router'
import { verifySolver, verifySourceRouter, type BurnHandlers } from '@/libs/crosschain/verify'
import { formatUsdc, parseAmount } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useCrossChainQuote } from '@/libs/hooks/useCrossChain'
import { useGaslessConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, type FlowContext } from '@/libs/hooks/useTxFlow'
import { FlowError } from '@/libs/onchain'
import { randomBytes32, receiveAuthorizationTypedData, sourceRouterBurnNonce, usdcDomainMatches } from '@/libs/protocol'
import type { DeploymentScope } from '@/libs/query-keys'
import { pollRelay, sameAddress as same } from '@/libs/relay'

type Address = `0x${string}`
type EnabledConfig = Extract<CrossChainConfig, { enabled: true }>

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約") },
  { key: 'sign', label: t("簽署 USDC 授權（免 gas）") },
  { key: 'submit', label: t("交給 Gateway 代送") },
  { key: 'relay', label: t("代送燒毀上鏈") },
]))

function relayKey(scope: DeploymentScope, address: string): string {
  return `x402:crosschain-relay:${scope.chainId}:${scope.vault.toLowerCase()}:${address.toLowerCase()}`
}

function readRelayId(key: string): string | null {
  try {
    const value = window.sessionStorage.getItem(key)
    return value && /^[0-9a-fA-F-]{36}$/.test(value) ? value : null
  } catch {
    return null
  }
}

/** 這個帳戶有進行中的代送：跨鏈入金頁要切到免 gas，表單掛載後才會接續追蹤，使用者才不會以為沒送出而再簽一次。 */
export function hasPendingRelay(scope: DeploymentScope, address: string): boolean {
  return readRelayId(relayKey(scope, address)) !== null
}

function writeRelayId(key: string, id: string | null): void {
  try {
    if (id === null) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, id)
  } catch {
    // sessionStorage 不可用時只是重新整理後不會自動接續；入金紀錄仍可找到這筆入金。
  }
}

export default function CrossChainGaslessForm({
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
  const enabled = c.meta?.features.gasless?.burn === true
  const configQuery = useGaslessConfig(c.scope, enabled)
  const burn = configQuery.view.state === 'ready' ? configQuery.view.data.burn : null
  const target: BurnTarget = useMemo(
    () => ({
      source: { chainId: source.chainId, usdc: source.usdc, tokenMessenger: source.tokenMessenger },
      destination: { chainId: config.destination.chainId, domain: config.destination.domain, solver: config.destination.solver },
    }),
    [source, config]
  )
  const problems = useMemo(
    () => (burn ? [...gaslessBurnConfigProblems(burn, target), ...sourceRouterPinProblems(appConfig.deployment, { router: burn.router })] : []),
    [burn, target]
  )

  const [amountText, setAmountText] = useState('')
  const [request, setRequest] = useState<RelayRequest | null>(null)
  const fee = parseAmount(burn?.minFee) ?? null
  const amount = parseUsdcInput(amountText)
  const net = amount !== null && fee !== null ? amount - fee : null
  const amountError = useMemo(() => {
    if (!burn || amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (fee !== null && amount <= fee) return t("金額必須大於代送手續費。")
    const min = parseAmount(burn.minAmount)
    const max = parseAmount(burn.maxAmount)
    if (net !== null && min !== null && net < min) return t("扣除手續費後至少要 {0} USDC。", formatUsdc(burn.minAmount))
    if (max !== null && amount > max) return t("單筆上限 {0} USDC。", formatUsdc(burn.maxAmount))
    return null
  }, [burn, amountText, amount, fee, net])

  // 報價依扣除手續費後實際燒毀的金額計算
  const netValid = net !== null && net > BigInt(0) && amountError === null
  const quoteQuery = useCrossChainQuote(burn ? c.scope : null, netValid ? (net as bigint).toString() : null, mode)
  const quote = quoteQuery.view.state === 'ready' && net !== null && BigInt(quoteQuery.view.data.amount) === net ? quoteQuery.view.data : null
  const termsProblems = useMemo(
    () => (quote && net !== null ? burnTermsProblems({ amount: net, maxFee: BigInt(quote.maxFee), minFinalityThreshold: quote.minFinalityThreshold, mode }) : []),
    [quote, net, mode]
  )
  const fronted = quote !== null && mode === 'solver' && quote.fronted.available
  const receive = quote ? (fronted ? quote.fronted.userAmount : quote.direct.userAmount) : null

  useEffect(() => onBusyChange(flow.busy), [flow.busy, onBusyChange])

  const key = c.scope && c.address ? relayKey(c.scope, c.address) : null

  /** 追蹤代送請求直到燒毀上鏈，再交給跨鏈入金頁（送件後與重新整理後接續共用）。 */
  const track = async (ctx: FlowContext, id: string, initial: RelayRequest | null, storageKey: string | null) => {
    const txHash = await ctx.step('relay', async () => {
      const outcome = await pollRelay({
        fetch: () => fetchRelayRequest(id),
        initial,
        onUpdate: (r) => {
          setRequest(r)
          if (r.txHash) ctx.tx('relay', r.txHash)
          ctx.detail('relay', t("代送狀態：{0}{1}", r.status, r.external ? t("（由其他送出者完成）") : ''))
        },
      })
      if (outcome.kind === 'confirmed') {
        if (!outcome.request.txHash) throw new FlowError(t("Gateway 回報代送已完成，卻沒有交易雜湊。請到下方最近的跨鏈入金查看。"))
        return outcome.request.txHash
      }
      if (outcome.kind === 'failed') {
        const r = outcome.request
        if (storageKey) writeRelayId(storageKey, null)
        throw new FlowError(t("代送沒有完成（{0}）。資金沒有變動{1}。", r.status, r.lastError ? t("：{0}", r.lastError.slice(0, 120)) : ''))
      }
      // 結果未知：保留請求編號，重新整理後繼續追蹤；不能當成失敗而再簽一次
      throw new FlowError(t("代送等待逾時，結果還不確定。授權過期前仍可能被送出；重新整理會繼續追蹤，請先不要重新簽名。"))
    })
    if (storageKey) writeRelayId(storageKey, null)
    await handlers.onBurned(txHash)
  }

  // 重新整理後接續進行中的代送
  const resumed = useRef<string | null>(null)
  useEffect(() => {
    if (!key || resumed.current === key) return
    const id = readRelayId(key)
    if (!id) return
    resumed.current = key
    void flow.run(async (ctx) => {
      ctx.mark('check', 'done')
      ctx.mark('sign', 'done')
      ctx.mark('submit', 'done', t("請求 {0}…（接續先前送出的請求）", id.slice(0, 8)))
      try {
        const current = await fetchRelayRequest(id)
        setRequest(current)
        await track(ctx, id, current, key)
      } catch (error) {
        if (isNotFound(error)) {
          writeRelayId(key, null)
          throw new FlowError(t("Gateway 找不到先前送出的代送請求。請到下方最近的跨鏈入金確認，再決定是否重新入金。"))
        }
        throw error
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在帳戶或部署改變時檢查一次
  }, [key])

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !burn) throw new FlowError(t("此部署未啟用跨鏈的免 gas 入金，或設定尚未載入。"))
      const vault = c.env.meta.deployment.contracts.vault
      if (amount === null || amountError || fee === null || net === null) throw new FlowError(amountError ?? t("請輸入金額。"))
      if (!quote) throw new FlowError(t("報價尚未更新，請稍候再試。"))
      const maxFee = BigInt(quote.maxFee)
      const minFinalityThreshold = finalityFor(mode)
      const session = await getSession(source.chainId)
      const prepared = await ctx.step('check', async () => {
        if (problems.length > 0) throw new FlowError(t("{0}，沒有簽名。", problems.join(t("；"))))
        if (termsProblems.length > 0) throw new FlowError(t("{0}，沒有簽名。", termsProblems.join(t("；"))))
        if (!isLocalChain(config.destination.chainId)) {
          const solver = await verifySolver({ destinationChainId: config.destination.chainId, solver: config.destination.solver, vault })
          if (solver !== 'ok') throw new FlowError(solver === 'mismatch' ? text.solverMismatch : text.solverUnverified)
        }
        await verifySourceRouter(session.publicClient, burn.router, target)
        const domain = burn.usdcDomain
        const usdc = source.usdc as Address
        if (!domain) throw new FlowError(t("USDC 的簽名 domain 與來源鏈的 USDC 不符，沒有簽名。"))
        const separator = await session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'DOMAIN_SEPARATOR' })
        if (!usdcDomainMatches(domain, separator)) throw new FlowError(t("USDC 的簽名 domain 與來源鏈的 USDC 不符，沒有簽名。"))
        const balance = await session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
        if (balance < amount) throw new FlowError(t("{0} 的錢包中只有 {1} USDC。", chainDisplayName(source.chainId), formatUsdc(balance.toString())))
        const salt = randomBytes32()
        const nonce = sourceRouterBurnNonce({ chainId: source.chainId, router: burn.router, beneficiary: session.account, fee, feeRecipient: burn.feeRecipient, maxFee, minFinalityThreshold, salt })
        const onChainNonce = await session.publicClient.readContract({
          address: burn.router as Address,
          abi: SOURCE_ROUTER_ABI,
          functionName: 'burnNonce',
          args: [{ beneficiary: session.account, salt, maxFee, minFinalityThreshold }, fee, burn.feeRecipient as Address],
        })
        if (!same(onChainNonce, nonce)) throw new FlowError(t("本機計算的 nonce 與 Router 不同，沒有簽名。"))
        const block = await session.publicClient.getBlock()
        const validity = Math.max(burn.minValiditySeconds + 600, 1800)
        const validBefore = block.timestamp + BigInt(validity)
        ctx.detail('check', t("授權有效到鏈上時間 +{0} 分鐘", Math.round(validity / 60)))
        return { domain, salt, nonce, validBefore }
      })
      const signature = await ctx.step('sign', () =>
        session.walletClient.signTypedData({
          account: session.account,
          ...receiveAuthorizationTypedData({
            usdcDomain: prepared.domain,
            from: session.account,
            router: burn.router,
            value: amount,
            validAfter: BigInt(0),
            validBefore: prepared.validBefore,
            nonce: prepared.nonce,
          }),
        })
      )
      const accepted = await ctx.step('submit', async () => {
        const r = await submitGaslessBurn({
          chainId: source.chainId,
          from: session.account,
          beneficiary: session.account,
          amount: amount.toString(),
          fee: fee.toString(),
          feeRecipient: burn.feeRecipient,
          validAfter: '0',
          validBefore: prepared.validBefore.toString(),
          salt: prepared.salt,
          signature,
          maxFee: maxFee.toString(),
          minFinalityThreshold,
        })
        setRequest(r)
        if (key) writeRelayId(key, r.id)
        ctx.detail('submit', t("請求 {0}…{1}", r.id.slice(0, 8), r.replay ? t("（同一份簽名，沿用既有請求）") : ''))
        return r
      })
      await track(ctx, accepted.id, accepted, key)
      setAmountText('')
    })

  if (c.env.status === 'ready' && !enabled) return <p className="text-sm text-text-muted">{t("此部署未啟用跨鏈的免 gas 入金。可改用錢包燒毀。")}</p>

  return (
    <div className="space-y-5">
      {!gate.ok && gate.notice}
      {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
      <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
      {configQuery.view.state === 'ready' && !burn && <p className="text-sm text-text-muted">{t("此部署未啟用跨鏈的免 gas 入金。可改用錢包燒毀。")}</p>}
      {problems.length > 0 && (
        <Notice tone="error" title={t("免 gas 燒毀的設定沒有通過核對，已停用")}>
          {problems.map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
        </Notice>
      )}
      {burn && (
        <>
          <AmountField
            id="crosschain-gasless-amount"
            label={t("授權金額（含手續費）")}
            value={amountText}
            onChange={setAmountText}
            error={amountError}
            hint={t("單筆 {0}～{1} USDC", formatUsdc(burn.minAmount), formatUsdc(burn.maxAmount))}
            disabled={flow.busy}
          />
          <dl className="space-y-1.5 rounded-[12px] bg-surface-subtle px-4 py-3 text-sm" aria-live="polite">
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{t("代送手續費（從金額扣除）")}</dt>
              <dd className="tabular-nums text-ink">{formatUsdc(burn.minFee)} USDC</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{t("燒毀金額")}</dt>
              <dd className="tabular-nums text-ink">{netValid ? `${formatUsdc((net as bigint).toString())} USDC` : '—'}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{t("Circle 費用上限")}</dt>
              <dd className="tabular-nums text-ink">{quote ? `${formatUsdc(quote.maxFee)} USDC` : '—'}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{!quote ? t("預估入帳") : fronted ? t("預估入帳（Solver 墊付）") : t("預估入帳（Circle 證明後）")}</dt>
              <dd className="font-semibold tabular-nums text-ink">{receive ? `${formatUsdc(receive)} USDC` : '—'}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-text-secondary">{t("手續費收款人")}</dt>
              <dd className="truncate font-mono text-xs text-text-secondary" title={burn.feeRecipient}>
                {burn.feeRecipient.slice(0, 10)}…
              </dd>
            </div>
            {quote && mode === 'solver' && !quote.fronted.available && (
              <div className="border-t-2 border-dashed border-line pt-2 text-xs text-amber-900">{text.frontUnavailable(quote.fronted.reason ? text.reasonLabel[quote.fronted.reason] ?? quote.fronted.reason : '—')}</div>
            )}
            {termsProblems.length > 0 && (
              <div className="space-y-0.5 border-t-2 border-dashed border-line pt-2 text-xs text-red-700">
                <p className="font-medium">{t("報價沒有通過核對，不能簽名：")}</p>
                {termsProblems.map((problem) => (
                  <p key={problem}>{problem}</p>
                ))}
              </div>
            )}
            {quoteQuery.view.state === 'error' && <div className="border-t-2 border-dashed border-line pt-2 text-xs text-red-700">{describeApiError(quoteQuery.view.error)}</div>}
          </dl>
          <p className="flex items-center gap-1.5 text-xs text-text-muted">
            <Fuel size={13} aria-hidden />
            {t("不需要持有 ETH。簽名時會請錢包切換到 {0}，這不會花費 gas。", chainDisplayName(source.chainId))}
          </p>
          <TxActionButton
            status={flow.status}
            steps={flow.steps}
            wide
            onClick={submit}
            disabled={!gate.ok || flow.busy || amount === null || amountError !== null || !quote || problems.length > 0 || termsProblems.length > 0}
          >
            {t("簽名並交給代送")}</TxActionButton>
          {flow.status !== 'idle' && <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={explorerUrl(source.chainId)} />}
          {request && <p className="break-all text-2xs text-text-muted">{t("請求編號")} {request.id}</p>}
        </>
      )}
    </div>
  )
}
