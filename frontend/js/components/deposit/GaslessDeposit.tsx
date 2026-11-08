'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * Gasless 入金（規格 v3 §13.2）：使用者只簽 USDC 的 EIP-3009 ReceiveWithAuthorization，由沒有鏈上特權的代送者送出並付 gas。
 *
 * 簽名內容：from＝你、to＝DepositRouter、金額、有效期間，以及由「受益人、手續費、手續費收款人、salt」算出的 nonce。
 * 代送者更改其中任何一項，Router 算出的 nonce 就不是你簽的，USDC 會拒絕；手續費從金額中扣除，其餘存入你的 Vault 帳戶。
 *
 * 送出前核對：Router 指向目前的 Vault 與 USDC、USDC 的 EIP-712 domain 就是 Vault 的 USDC、nonce 標籤與鏈上 Router 的計算一致。
 * 有釘選部署位址時，Router 必須等於釘選的 depositRouter（N-11）：Router 自己回報的 vault()／usdc() 可以偽造。
 */
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Fuel } from 'lucide-react'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { fetchRelayRequest, submitGaslessDeposit, type RelayRequest } from '@/libs/api/funds'
import { DEPOSIT_ROUTER_ABI, ERC20_ABI } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { formatUsdc, parseAmount } from '@/libs/format'
import { appConfig } from '@/libs/config'
import { routerPinProblems } from '@/libs/environment'
import { useConsole } from '@/libs/hooks/useConsole'
import { useGaslessConfig } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession } from '@/libs/hooks/useTxFlow'
import { FlowError, verifyDeployment } from '@/libs/onchain'
import { DEPOSIT_TAG, depositRouterNonce, randomBytes32, receiveAuthorizationTypedData, usdcDomainMatches } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'
import { pollRelay, sameAddress as same, sleep } from '@/libs/relay'

type Address = `0x${string}`

const STEPS = lazy(() => ([
  { key: 'check', label: t("核對合約") },
  { key: 'sign', label: t("簽署 USDC 授權（免 gas）") },
  { key: 'submit', label: t("交給 Gateway 代送") },
  { key: 'relay', label: t("代送上鏈") },
  { key: 'sync', label: t("Gateway 入帳") },
]))

export default function GaslessDeposit() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  const enabledInMeta = c.meta?.features.gasless?.deposit === true
  const configQuery = useGaslessConfig(c.scope, enabledInMeta)
  const config = configQuery.view.state === 'ready' ? configQuery.view.data.deposit : null
  const [amountText, setAmountText] = useState('')
  const [request, setRequest] = useState<RelayRequest | null>(null)

  const fee = parseAmount(config?.minFee) ?? null
  const amount = parseUsdcInput(amountText)
  const net = amount !== null && fee !== null ? amount - fee : null
  const amountError = useMemo(() => {
    if (!config || amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (fee !== null && amount <= fee) return t("金額必須大於代送手續費。")
    const min = parseAmount(config.minAmount)
    const max = parseAmount(config.maxAmount)
    if (net !== null && min !== null && net < min) return t("扣除手續費後至少要 {0} USDC。", formatUsdc(config.minAmount))
    if (max !== null && amount > max) return t("單筆上限 {0} USDC。", formatUsdc(config.maxAmount))
    return null
  }, [config, amountText, amount, fee, net])

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !config) throw new FlowError(t("此部署未啟用 Gasless 入金，或設定尚未載入。"))
      if (amount === null || amountError || fee === null) throw new FlowError(amountError ?? t("請輸入金額。"))
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      const prepared = await ctx.step('check', async () => {
        if (config.chainId !== meta.chainId) throw new FlowError(t("Gasless 設定的鏈與目前的部署不同。"))
        if (!same(config.vault, meta.deployment.contracts.vault)) throw new FlowError(t("Gasless 設定的 Vault 與目前的部署不同。"))
        if (!same(config.nonceTag, DEPOSIT_TAG)) throw new FlowError(t("Gateway 回報的 nonce 標籤與合約不同。"))
        const pinProblems = routerPinProblems(appConfig.deployment, { router: config.router })
        if (pinProblems.length > 0) throw new FlowError(t("{0}，沒有簽名。", pinProblems.join(t("；"))))
        const { usdc } = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { router: config.router })
        if (!same(config.usdc, usdc)) throw new FlowError(t("Gasless 設定的 USDC 與 Vault 的不同。"))
        const domain = config.usdcDomain
        if (!domain || !same(domain.verifyingContract, usdc) || domain.chainId !== meta.chainId) {
          throw new FlowError(t("USDC 的簽名 domain 與 Vault 的 USDC 不符，沒有簽名。"))
        }
        const separator = await session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'DOMAIN_SEPARATOR' })
        if (!usdcDomainMatches(domain, separator)) throw new FlowError(t("USDC 的簽名 domain 與 Vault 的 USDC 不符，沒有簽名。"))
        const balance = await session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
        if (balance < amount) throw new FlowError(t("錢包中只有 {0} USDC。", formatUsdc(balance.toString())))
        const salt = randomBytes32()
        const nonce = depositRouterNonce({ chainId: meta.chainId, router: config.router, beneficiary: session.account, fee, feeRecipient: config.feeRecipient, salt })
        const onChainNonce = await session.publicClient.readContract({
          address: config.router as Address,
          abi: DEPOSIT_ROUTER_ABI,
          functionName: 'depositNonce',
          args: [session.account, fee, config.feeRecipient as Address, salt],
        })
        if (!same(onChainNonce, nonce)) throw new FlowError(t("本機計算的 nonce 與 Router 不同，沒有簽名。"))
        const block = await session.publicClient.getBlock()
        const validity = Math.max(config.minValiditySeconds + 600, 1800)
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
            router: config.router,
            value: amount,
            validAfter: BigInt(0),
            validBefore: prepared.validBefore,
            nonce: prepared.nonce,
          }),
        })
      )
      const accepted = await ctx.step('submit', async () => {
        const r = await submitGaslessDeposit({
          chainId: meta.chainId,
          from: session.account,
          beneficiary: session.account,
          amount: amount.toString(),
          fee: fee.toString(),
          feeRecipient: config.feeRecipient,
          validAfter: '0',
          validBefore: prepared.validBefore.toString(),
          salt: prepared.salt,
          signature,
        })
        setRequest(r)
        ctx.detail('submit', t("請求 {0}…{1}", r.id.slice(0, 8), r.replay ? t("（同一份簽名，沿用既有請求）") : ''))
        return r
      })

      // 等待代送與入帳：同一個請求持續查詢（共用的代送輪詢，終態與逾時規則與出金相同）
      let latest: RelayRequest = accepted
      await ctx.step('relay', async () => {
        const outcome = await pollRelay({
          fetch: () => fetchRelayRequest(accepted.id),
          initial: accepted,
          onUpdate: (r) => {
            latest = r
            setRequest(r)
            if (r.txHash) ctx.tx('relay', r.txHash)
            ctx.detail('relay', t("代送狀態：{0}{1}", r.status, r.external ? t("（由其他送出者完成）") : ''))
          },
        })
        if (outcome.kind === 'confirmed') return
        if (outcome.kind === 'failed') {
          const r = outcome.request
          throw new FlowError(t("代送沒有完成（{0}）。資金沒有變動{1}。", r.status, r.lastError ? t("：{0}", r.lastError.slice(0, 120)) : ''))
        }
        throw new FlowError(t("代送等待逾時。授權過期前仍可能被送出；進度可在「鏈上活動」的代送紀錄查看，請先不要重新簽名。"))
      })
      ctx.mark('sync', 'active', t("等待區塊達到 safe finality…"))
      const syncDeadline = Date.now() + 5 * 60_000
      while (Date.now() < syncDeadline && !latest.credit?.ledgerApplied) {
        await sleep(5_000)
        latest = await fetchRelayRequest(accepted.id).catch(() => latest)
        setRequest(latest)
      }
      ctx.mark('sync', latest.credit?.ledgerApplied ? 'done' : 'pending', latest.credit?.ledgerApplied ? t("已入帳 {0} USDC", formatUsdc(latest.netAmount)) : t("交易已生效；區塊達到 safe finality 後會自動入帳。"))
      if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
      setAmountText('')
    })

  if (c.env.status === 'ready' && !enabledInMeta) {
    return <div className="card card-body text-sm text-text-muted">{t("此部署未啟用 Gasless 入金（GASLESS_ENABLED）。可改用錢包入金或跨鏈入金。")}</div>
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="gasless-deposit">
        <div className="card-header">
          <h2 id="gasless-deposit" className="card-title">
            {t("免 gas 入金")}</h2>
          <span className="flex items-center gap-1 text-xs text-text-muted">
            <Fuel size={13} aria-hidden />
            {t("不需要持有 ETH")}</span>
        </div>
        <div className="card-body space-y-5">
          {gate.notice}
          {configQuery.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          <QueryFootnote view={configQuery.view} retry={configQuery.retry} />
          {config && (
            <>
              <AmountField
                id="gasless-amount"
                label={t("授權金額（含手續費）")}
                value={amountText}
                onChange={setAmountText}
                error={amountError}
                hint={t("單筆 {0}～{1} USDC", formatUsdc(config.minAmount), formatUsdc(config.maxAmount))}
                disabled={flow.busy}
              />
              <dl className="space-y-1.5 rounded-[12px] bg-surface-subtle px-4 py-3 text-sm">
                <div className="flex justify-between">
                  <dt className="text-text-secondary">{t("代送手續費（從金額扣除）")}</dt>
                  <dd className="tabular-nums text-ink">{formatUsdc(config.minFee)} USDC</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-text-secondary">{t("存入 Vault")}</dt>
                  <dd className="font-semibold tabular-nums text-ink">{net !== null && net > BigInt(0) ? `${formatUsdc(net.toString())} USDC` : '—'}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-text-secondary">{t("手續費收款人")}</dt>
                  <dd className="truncate font-mono text-xs text-text-secondary" title={config.feeRecipient}>
                    {config.feeRecipient.slice(0, 10)}…
                  </dd>
                </div>
              </dl>
              <TxActionButton
                status={flow.status}
                steps={flow.steps}
                wide
                celebrate="coin"
                onClick={submit}
                disabled={!gate.ok || flow.busy || amount === null || amountError !== null}
              >
                {t("簽名並交給代送")}</TxActionButton>
            </>
          )}
        </div>
      </section>
      <aside className="space-y-4">
        <div className="card card-body">
          <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
          <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
          {request && <p className="mt-3 break-all text-2xs text-text-muted">{t("請求編號")} {request.id}</p>}
        </div>
      </aside>
    </div>
  )
}
