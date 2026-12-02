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
 * 送件後請求編號存入 localStorage（libs/pending-store.ts）：重新整理或關掉分頁後回來都接續追蹤，避免以為沒送出而再簽一次
 * （兩份授權都會生效）。本機沒有紀錄時，改用跨鏈入金頁從 Gateway 找到的進行中代送（activeRelay）接續；
 * 有還沒上鏈的代送時，再送一筆要先確認（2026-12-02 真人測試 2.5）。
 * 燒毀有 1 個確認（CONFIRMED）就交給跨鏈入金頁登記與追蹤，但請求編號保留到 finalized（§13.4）：在那之前被重組掉時，
 * Gateway 以同一份授權重送，交易雜湊會改變，這裡改把新的雜湊交給跨鏈入金頁。
 * 代送失敗或 Gateway 停機時資金沒有變動；已簽的授權逾期失效。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Fuel } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import Notice from '@/js/components/status/Notice'
import AmountField from '@/js/components/tx/AmountField'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { depositText as text } from '@/lang/app'
import { describeApiError, isNotFound } from '@/libs/api/errors'
import { fetchRelayRequest, gaslessBurnFor, submitGaslessBurn, type RelayRequest } from '@/libs/api/funds'
import { sourceFeatureEnabled } from '@/libs/api/validate'
import type { CrossChainConfig, CrossChainMode, CrossChainSource } from '@/libs/api/types'
import { chainDisplayName, explorerUrl, isLocalChain } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import { ERC20_ABI, SOURCE_ROUTER_ABI } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { burnTermsProblems, finalityFor, gaslessBurnConfigProblems, sourceRouterPinProblems, type BurnTarget } from '@/libs/crosschain/source-router'
import { verifySolver, verifySourceRouter, type BurnHandlers } from '@/libs/crosschain/verify'
import { formatUsdc, parseAmount } from '@/libs/format'
import { clearStored, readStored, writeStored } from '@/libs/pending-store'
import { useConsole } from '@/libs/hooks/useConsole'
import { useCrossChainQuote } from '@/libs/hooks/useCrossChain'
import { useGaslessConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, type FlowContext } from '@/libs/hooks/useTxFlow'
import { FlowError } from '@/libs/onchain'
import { randomBytes32, receiveAuthorizationTypedData, sourceRouterBurnNonce, usdcDomainMatches } from '@/libs/protocol'
import { queryKeys, type DeploymentScope } from '@/libs/query-keys'
import { pollRelay, sameAddress as same, watchRelayFinality } from '@/libs/relay'
import { duplicateGuard, relayToResume } from '@/libs/resume'
import { guardTypedData } from '@/libs/typed-data-guard'

type Address = `0x${string}`
type EnabledConfig = Extract<CrossChainConfig, { enabled: true }>

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約") },
  { key: 'sign', label: t("簽署 USDC 授權（免 gas）") },
  { key: 'submit', label: t("交給 Gateway 代送") },
  { key: 'relay', label: t("代送燒毀上鏈") },
  { key: 'register', label: t("向 Gateway 登記入金") },
]))

function relayKey(scope: DeploymentScope, address: string): string {
  return `x402:crosschain-relay:${scope.chainId}:${scope.vault.toLowerCase()}:${address.toLowerCase()}`
}

const validRelayId = (value: unknown): string | null => (typeof value === 'string' && /^[0-9a-fA-F-]{36}$/.test(value) ? value : null)

// 存在 localStorage（libs/pending-store.ts）：關掉分頁後回來仍能接續；舊版 sessionStorage 存的是編號本身
function readRelayId(key: string): string | null {
  return readStored(key, { validate: validRelayId, legacy: validRelayId })
}

/** 這個帳戶有進行中的代送：跨鏈入金頁要切到免 gas，表單掛載後才會接續追蹤，使用者才不會以為沒送出而再簽一次。 */
export function hasPendingRelay(scope: DeploymentScope, address: string): boolean {
  return readRelayId(relayKey(scope, address)) !== null
}

function writeRelayId(key: string, id: string): void {
  // 無法儲存只是失去自動接續；跨鏈入金頁仍會向 Gateway 查詢進行中的代送（libs/resume.ts）
  writeStored(key, id)
}

/** 只清掉這一筆：等待 finality 期間使用者可能已送出下一筆，不能把它的編號一起清掉 */
function clearRelayId(key: string, id: string): void {
  if (readRelayId(key) === id) clearStored(key)
}

export default function CrossChainGaslessForm({
  config,
  source,
  mode,
  handlers,
  onBusyChange,
  activeRelay = null,
}: {
  config: EnabledConfig
  source: CrossChainSource
  mode: CrossChainMode
  handlers: BurnHandlers
  onBusyChange: (busy: boolean) => void
  /** 跨鏈入金頁從 Gateway 找到、這個帳戶仍在進行中的免 gas 燒毀（libs/resume.ts）；本機沒有紀錄時用它接續 */
  activeRelay?: RelayRequest | null
}) {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const flow = useTxFlow(STEPS)
  // 這條來源鏈有沒有免 gas 燒毀：/meta 的 burnSourceChainIds 為準（舊版 Gateway 只有布林值，代表第一條來源鏈）
  const gasless = c.meta?.features.gasless ?? null
  const enabled = sourceFeatureEnabled(gasless?.burn, gasless?.burnSourceChainIds, source.chainId, config.sources[0]?.chainId === source.chainId)
  const configQuery = useGaslessConfig(c.scope, enabled)
  // 只用這條來源鏈的那一筆（burns[]；舊版 Gateway 的單一 burn 也要 chainId 相符）
  const burn = configQuery.view.state === 'ready' ? gaslessBurnFor(configQuery.view.data, source.chainId) : null
  const target: BurnTarget = useMemo(
    () => ({
      source: { chainId: source.chainId, usdc: source.usdc, tokenMessenger: source.tokenMessenger, router: source.sourceRouter },
      destination: { chainId: config.destination.chainId, domain: config.destination.domain, solver: config.destination.solver },
    }),
    [source, config]
  )
  const problems = useMemo(
    () => (burn ? [...gaslessBurnConfigProblems(burn, target), ...sourceRouterPinProblems(appConfig.deployment, source.chainId, { router: burn.router })] : []),
    [burn, target, source.chainId]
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
  const quoteQuery = useCrossChainQuote(burn ? c.scope : null, netValid ? (net as bigint).toString() : null, mode, source.chainId)
  const quote = quoteQuery.view.state === 'ready' && net !== null && BigInt(quoteQuery.view.data.amount) === net ? quoteQuery.view.data : null
  const termsProblems = useMemo(
    () => (quote && net !== null ? burnTermsProblems({ amount: net, maxFee: BigInt(quote.maxFee), minFinalityThreshold: quote.minFinalityThreshold, mode }) : []),
    [quote, net, mode]
  )
  const fronted = quote !== null && mode === 'solver' && quote.fronted.available
  const receive = quote ? (fronted ? quote.fronted.userAmount : quote.direct.userAmount) : null

  useEffect(() => onBusyChange(flow.busy), [flow.busy, onBusyChange])
  // 處理途中被卸載（例如跨鏈設定重新查詢失敗）時，不能讓跨鏈入金頁一直停在「處理中」；
  // 代送的請求編號仍在 sessionStorage，表單再次出現時會接續追蹤
  useEffect(() => () => onBusyChange(false), [onBusyChange])

  // 只在以已連接的錢包操作時接續與保存：唯讀檢視他人地址（?address=）時不接續對方的代送、不寫入本機
  const canResume = c.account.mode === 'wallet'
  const key = canResume && c.scope && c.address ? relayKey(c.scope, c.address) : null
  const queryClient = useQueryClient()
  /** 讓 Gateway 的代送清單立即重新抓取（預設 60 秒一次）：防重複簽名的提醒與接續才不會用到舊狀態 */
  const refreshRelays = () => {
    if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.userRelayRequests(c.scope, c.address, 1, 1).slice(0, -2) })
  }

  // 已交給跨鏈入金頁、但還沒達到 finality 的代送：繼續追蹤，被重組而重送時把新的雜湊交給跨鏈入金頁
  const [watch, setWatch] = useState<{ id: string; txHash: string; key: string | null; chainId: number } | null>(null)
  const [watchNotice, setWatchNotice] = useState<{ tone: 'warning' | 'error'; text: string } | null>(null)
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers
  useEffect(() => {
    if (!watch) return
    const controller = new AbortController()
    void (async () => {
      const outcome = await watchRelayFinality({
        fetch: () => fetchRelayRequest(watch.id),
        txHash: watch.txHash,
        onUpdate: setRequest,
        onReplaced: async (txHash) => {
          setWatchNotice({ tone: 'warning', text: t("代送的燒毀交易在 finality 前被重組，Gateway 已用同一份授權重送；改追蹤新的交易 {0}…", txHash.slice(0, 10)) })
          const result = await handlersRef.current.onBurned(txHash, watch.chainId)
          if (!result.ok) setWatchNotice({ tone: 'warning', text: t("代送已重送為新的交易 {0}…，但 Gateway 還沒登記：{1}。款項不會遺失，可在下方重試登記或自行入帳。", txHash.slice(0, 10), result.message) })
        },
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (outcome.kind === 'finalized') {
        if (watch.key) clearRelayId(watch.key, watch.id)
      } else if (outcome.kind === 'failed') {
        if (watch.key) clearRelayId(watch.key, watch.id)
        setWatchNotice({ tone: 'error', text: t("代送的燒毀交易在 finality 前被重組，且沒有重送成功（{0}）。資金沒有變動；請先確認下方的入金紀錄，再決定是否重新入金。", outcome.request.status) })
      }
      // 逾時：保留請求編號，重新整理後繼續追蹤
    })()
    return () => controller.abort()
  }, [watch])

  /** 追蹤代送請求直到燒毀上鏈，再交給跨鏈入金頁（送件後與重新整理後接續共用）。 */
  const track = async (ctx: FlowContext, id: string, initial: RelayRequest | null, storageKey: string | null) => {
    const confirmed = await ctx.step('relay', async () => {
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
        const r = outcome.request
        if (!r.txHash) throw new FlowError(t("Gateway 回報代送已完成，卻沒有交易雜湊。請到下方最近的跨鏈入金查看。"))
        if (!r.finalized) ctx.detail('relay', t("已上鏈，等待 finality（被重組時 Gateway 會自動重送）"))
        // 請求所在的來源鏈（重新整理後接續的請求可能不是目前選的來源鏈）
        return { txHash: r.txHash, finalized: r.finalized, chainId: r.chainId ?? source.chainId }
      }
      if (outcome.kind === 'failed') {
        const r = outcome.request
        if (storageKey) clearRelayId(storageKey, id)
        throw new FlowError(t("代送沒有完成（{0}）。資金沒有變動{1}。", r.status, r.lastError ? t("：{0}", r.lastError.slice(0, 120)) : ''))
      }
      // 結果未知：保留請求編號，重新整理後繼續追蹤；不能當成失敗而再簽一次
      throw new FlowError(t("代送等待逾時，結果還不確定。授權過期前仍可能被送出；重新整理或到「鏈上活動」的代送紀錄都能繼續追蹤，請先不要重新簽名。"))
    })
    // 燒毀已上鏈，資金已經離開錢包：清掉輸入，避免誤以為沒送出而再入金一次
    setAmountText('')
    try {
      await ctx.step('register', async () => {
        const result = await handlers.onBurned(confirmed.txHash, confirmed.chainId)
        if (!result.ok) throw new FlowError(t("燒毀已上鏈，但 Gateway 還沒登記這筆入金：{0}。款項不會遺失，可在下方重試登記或自行入帳。", result.message))
      })
    } finally {
      refreshRelays()
      // 登記結束後（無論成敗）才開始追蹤 finality，被重組時的重新登記才不會與這次同時進行
      if (confirmed.finalized) {
        if (storageKey) clearRelayId(storageKey, id)
      } else {
        setWatchNotice(null)
        setWatch({ id, txHash: confirmed.txHash, key: storageKey, chainId: confirmed.chainId })
      }
    }
  }

  // 重新整理或關掉分頁後接續進行中的代送：先看本機紀錄，沒有時用 Gateway 上找到的（activeRelay）
  // handled：這個表單送出或接續過的請求，不會再接續一次（自己剛送出的請求也會出現在 Gateway 的清單裡）
  const handled = useRef<Set<string>>(new Set())
  const activeRelayId = activeRelay?.id ?? null
  useEffect(() => {
    if (!key) return
    const id = relayToResume({ canResume, busy: flow.busy, storedId: readRelayId(key), activeRelayId, handled: handled.current })
    if (!id) return
    handled.current.add(id)
    // 從 Gateway 找到的：記到本機，之後重新整理或關掉分頁再回來都能接續
    if (id === activeRelayId) writeRelayId(key, id)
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
          clearRelayId(key, id)
          throw new FlowError(t("Gateway 找不到先前送出的代送請求。請到下方最近的跨鏈入金確認，再決定是否重新入金。"))
        }
        throw error
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 帳戶、部署或 Gateway 上的進行中代送改變時檢查；同一筆只接續一次
  }, [key, activeRelayId])

  // 還沒上鏈的代送（QUEUED／SENT）：再送一筆前要先確認，避免以為沒送出而重複簽名（兩份授權都會生效）
  const [confirmedAnother, setConfirmedAnother] = useState<string | null>(null)
  const { relay: pendingRelay, needsConfirm } = duplicateGuard({ canResume, activeRelay, handled: handled.current, confirmedId: confirmedAnother })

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
        const domain = burn.usdcDomain
        const usdc = source.usdc as Address
        if (!domain) throw new FlowError(t("USDC 的簽名 domain 與來源鏈的 USDC 不符，沒有簽名。"))
        const salt = randomBytes32()
        const nonce = sourceRouterBurnNonce({ chainId: source.chainId, router: burn.router, beneficiary: session.account, fee, feeRecipient: burn.feeRecipient, maxFee, minFinalityThreshold, salt })
        // 彼此獨立的鏈上讀取同時進行；任何一項不符都不簽名
        const [solver, , separator, balance, onChainNonce, block] = await Promise.all([
          isLocalChain(config.destination.chainId)
            ? Promise.resolve('ok' as const)
            : verifySolver({ destinationChainId: config.destination.chainId, solver: config.destination.solver, vault }),
          verifySourceRouter(session.publicClient, burn.router, target),
          session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'DOMAIN_SEPARATOR' }),
          session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] }),
          session.publicClient.readContract({
            address: burn.router as Address,
            abi: SOURCE_ROUTER_ABI,
            functionName: 'burnNonce',
            args: [{ beneficiary: session.account, salt, maxFee, minFinalityThreshold }, fee, burn.feeRecipient as Address],
          }),
          session.publicClient.getBlock(),
        ])
        if (solver !== 'ok') throw new FlowError(solver === 'mismatch' ? text.solverMismatch : text.solverUnverified)
        if (!usdcDomainMatches(domain, separator)) throw new FlowError(t("USDC 的簽名 domain 與來源鏈的 USDC 不符，沒有簽名。"))
        if (balance < amount) throw new FlowError(t("{0} 的錢包中只有 {1} USDC。", chainDisplayName(source.chainId), formatUsdc(balance.toString())))
        if (!same(onChainNonce, nonce)) throw new FlowError(t("本機計算的 nonce 與 Router 不同，沒有簽名。"))
        const validity = Math.max(burn.minValiditySeconds + 600, 1800)
        const validBefore = block.timestamp + BigInt(validity)
        ctx.detail('check', t("授權有效到鏈上時間 +{0} 分鐘", Math.round(validity / 60)))
        return { domain, salt, nonce, validBefore }
      })
      const signature = await ctx.step('sign', () =>
        session.walletClient.signTypedData({
          account: session.account,
          ...guardTypedData(
            receiveAuthorizationTypedData({
              usdcDomain: prepared.domain,
              from: session.account,
              router: burn.router,
              value: amount,
              validAfter: BigInt(0),
              validBefore: prepared.validBefore,
              nonce: prepared.nonce,
            }),
            // 簽的是來源鏈上的 USDC 授權：鏈與 USDC 都以來源鏈為準
            { chainId: source.chainId, usdc: source.usdc }
          ),
        })
      )
      const accepted = await ctx.step('submit', async () => {
        const r = await submitGaslessBurn({
          sourceChainId: source.chainId,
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
        handled.current.add(r.id)
        if (key) writeRelayId(key, r.id)
        refreshRelays()
        ctx.detail('submit', t("請求 {0}…{1}", r.id.slice(0, 8), r.replay ? t("（同一份簽名，沿用既有請求）") : ''))
        return r
      })
      await track(ctx, accepted.id, accepted, key)
    })

  if (c.env.status === 'ready' && !enabled) return <p className="text-sm text-text-muted">{t("{0} 沒有啟用跨鏈的免 gas 入金。可改用錢包燒毀。", chainDisplayName(source.chainId))}</p>

  return (
    <div className="space-y-5">
      {!gate.ok && gate.notice}
      {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
      <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
      {configQuery.view.state === 'ready' && !burn && <p className="text-sm text-text-muted">{t("{0} 沒有啟用跨鏈的免 gas 入金。可改用錢包燒毀。", chainDisplayName(source.chainId))}</p>}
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
            {t("不需要 ETH；簽名時錢包會切換到 {0}，不花 gas。", chainDisplayName(source.chainId))}
          </p>
          {pendingRelay && !flow.busy && (
            <Notice tone="warning" title={t("你已經有一筆還沒上鏈的免 gas 入金")}>
              <p>
                {t("請求 {0}…（{1}）還在等代送上鏈；上鏈後會出現在下方的入金紀錄。再簽一筆的話，兩份授權都會生效。", pendingRelay.id.slice(0, 8), pendingRelay.status)}
              </p>
              {needsConfirm && (
                <label className="mt-2 flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={false} onChange={() => setConfirmedAnother(pendingRelay.id)} />
                  {t("我確定要再送一筆新的入金")}
                </label>
              )}
            </Notice>
          )}
          <TxActionButton
            status={flow.status}
            steps={flow.steps}
            wide
            onClick={submit}
            disabled={!gate.ok || flow.busy || needsConfirm || amount === null || amountError !== null || !quote || problems.length > 0 || termsProblems.length > 0}
          >
            {t("簽名並交給代送")}</TxActionButton>
          {flow.status !== 'idle' && <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={explorerUrl(request?.chainId ?? source.chainId)} />}
          {watchNotice && <Notice tone={watchNotice.tone}>{watchNotice.text}</Notice>}
          {request && <p className="break-all text-2xs text-text-muted">{t("請求編號")} {request.id}</p>}
        </>
      )}
    </div>
  )
}
