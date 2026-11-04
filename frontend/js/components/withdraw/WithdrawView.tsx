'use client'
import { t, tc, tn } from '@/libs/i18n'

/**
 * 出金（規格 v3 §4、§7、§13.3）。
 *
 *   1. 帳戶本人簽署 WithdrawRequest{account, amount, timestamp}
 *   2. Gateway 鎖定帳戶、核對鏈上可動用額後簽出 WithdrawProof（帳本：可用 → 出金處理中）
 *   3. 帳戶自行送出 Vault.userWithdraw／providerWithdraw，或由 Gateway 免費代送（Vault 另驗證步驟 1 的簽名）
 *   4. Indexer 套用 Withdrawn 事件後，Gateway 帳本銷帳
 *
 * 使用者與供應商在 Vault 中是同一個餘額（§7）；身分只決定呼叫哪個函式與紀錄類型。
 * Gateway 不可用時無法取得 proof，請改用「鏈上退出」（Exit）。
 */
import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowUpFromLine, Clock } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { Usdc } from '@/js/components/ui/primitives'
import { fetchRelayRequest, requestWithdraw, type AccountRole, type WithdrawProof } from '@/libs/api/funds'
import { VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, parseAmount } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useUserBalance } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess, type FlowContext, type WalletSession } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { clearPendingProof, readPendingProof, writePendingProof } from '@/libs/pending-withdraw'
import { withdrawRequestTypedData } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`
type Delivery = 'self' | 'relay'

const RELAY_TIMEOUT_MS = 10 * 60_000

function steps(delivery: Delivery) {
  return [
    { key: 'sign', label: t("簽署出金申請") },
    { key: 'proof', label: t("Gateway 簽出出金憑證") },
    { key: 'send', label: delivery === 'relay' ? t("Gateway 代送出金交易") : t("送出出金交易") },
    { key: 'sync', label: t("Gateway 同步") },
  ]
}

/** 核對 Gateway 回傳的 proof 就是這次申請的內容，不符就不送出。 */
function checkProof(proof: WithdrawProof, expect: { account: string; amount: bigint; vault: string; chainId: number; role: AccountRole }) {
  const problems: string[] = []
  if (proof.account.toLowerCase() !== expect.account.toLowerCase()) problems.push(t("帳戶"))
  if (parseAmount(proof.amount) !== expect.amount) problems.push(t("金額"))
  if (proof.vault.toLowerCase() !== expect.vault.toLowerCase()) problems.push('Vault')
  if (proof.chainId !== expect.chainId) problems.push(t("鏈"))
  if (proof.method !== (expect.role === 'provider' ? 'providerWithdraw' : 'userWithdraw')) problems.push(t("出金函式"))
  if (problems.length > 0) throw new FlowError(t("Gateway 回傳的出金憑證與申請內容不符（{0}），沒有送出交易。", problems.join(t("、"))))
}

async function sendProof(ctx: FlowContext, session: WalletSession, proof: WithdrawProof): Promise<bigint> {
  return ctx.step('send', async () => {
    const hash = await session.walletClient.writeContract({
      account: session.account,
      chain: session.chain,
      address: proof.vault as Address,
      abi: withErrors(VAULT_ABI),
      functionName: proof.method,
      args: [BigInt(proof.amount), BigInt(proof.deadline), BigInt(proof.nonce), proof.signature as Address],
    })
    ctx.tx('send', hash)
    ctx.detail('send', t("交易已送出，等待區塊確認…"))
    const { blockNumber } = await waitForSuccess(session.publicClient, hash)
    ctx.detail('send', t("已在區塊 {0} 確認", blockNumber.toString()))
    return blockNumber
  })
}

async function waitRelay(ctx: FlowContext, proof: WithdrawProof, chainId: number): Promise<bigint> {
  return ctx.step('send', async () => {
    if (!proof.relay) throw new FlowError(t("Gateway 沒有建立代送請求。出金憑證仍有效，可改為自行送出。"))
    const deadline = Date.now() + RELAY_TIMEOUT_MS
    while (Date.now() < deadline) {
      const r = await fetchRelayRequest(proof.relay.requestId).catch(() => null)
      if (r) {
        ctx.detail('send', t("代送狀態：{0}", r.status))
        const txHash = r.withdrawal?.txHash ?? r.txHash
        if (txHash) ctx.tx('send', txHash)
        if (r.status === 'CONFIRMED' && txHash) {
          const receipt = await readClient(chainId).getTransactionReceipt({ hash: txHash as Address })
          if (receipt.status !== 'success') throw new FlowError(t("代送交易執行失敗。出金憑證在期限內仍可自行送出。"))
          return receipt.blockNumber
        }
        if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(r.status)) {
          throw new FlowError(t("代送沒有完成（{0}{1}）。出金憑證在期限內仍可自行送出。", r.status, r.lastError ? t("：{0}", r.lastError.slice(0, 120)) : ''))
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 4_000))
    }
    throw new FlowError(t("代送等待逾時。出金憑證在期限內仍可自行送出，或稍後再回來查看。"))
  })
}

export default function WithdrawView() {
  const c = useConsole()
  const params = useSearchParams()
  const queryClient = useQueryClient()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()

  const [role, setRole] = useState<AccountRole>(params?.get('role') === 'provider' ? 'provider' : 'user')
  const [amountText, setAmountText] = useState('')
  const [delivery, setDelivery] = useState<Delivery>('self')
  const flow = useTxFlow(steps(delivery))
  const [pending, setPending] = useState<WithdrawProof | null>(null)

  const balance = useUserBalance(c.scope, c.address)
  const data = balance.view.state === 'ready' ? balance.view.data : null
  const available = parseAmount(data?.availableBalance)
  const reserved = parseAmount(data?.disputeReserved) ?? BigInt(0)
  const spendable = available === null ? null : available - reserved > BigInt(0) ? available - reserved : BigInt(0)
  const minAmount = parseAmount(c.meta?.minWithdrawAmount)
  const relayEnabled = c.meta?.features.gasless?.withdraw === true

  const amount = parseUsdcInput(amountText)
  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null) return t("請輸入正數，小數最多 6 位。")
    if (amount <= BigInt(0)) return t("金額必須大於 0。")
    if (minAmount !== null && amount < minAmount) return t("最低出金金額為 {0} USDC。", formatUsdc(minAmount.toString()))
    if (spendable !== null && amount > spendable) return t("超過可出金的餘額。")
    return null
  }, [amountText, amount, minAmount, spendable])

  useEffect(() => {
    if (!relayEnabled) setDelivery('self')
  }, [relayEnabled])
  // 換送出方式時，進度步驟的文字跟著換（流程執行中不會重設）
  const resetFlow = flow.reset
  useEffect(() => resetFlow(), [delivery, resetFlow])

  // 本機紀錄中尚未送出的出金憑證（換帳戶或部署時重新讀取）
  const vault = c.meta?.deployment.contracts.vault ?? null
  const chainId = c.meta?.chainId ?? null
  const wallet = c.account.mode === 'wallet' ? c.address : null
  useEffect(() => {
    if (!vault || !chainId || !wallet) return setPending(null)
    const proof = readPendingProof(chainId, vault, wallet)
    setPending(proof && proof.deadline > Math.floor(Date.now() / 1000) ? proof : null)
  }, [vault, chainId, wallet, flow.status])

  const refresh = () => {
    if (c.scope && c.address) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.userTransactions(c.scope, c.address, 1, 8).slice(0, 6) })
    }
  }

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊。"))
      if (amount === null || amountError) throw new FlowError(amountError ?? t("請輸入金額。"))
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts)
      const paused = await session.publicClient.readContract({ address: meta.deployment.contracts.vault as Address, abi: VAULT_ABI, functionName: 'isPaused' })
      if (paused) throw new FlowError(t("Vault 目前暫停出入金，出金暫時無法進行。逐筆結算與 Exit 不受影響，可改用鏈上退出。"))

      const timestamp = Math.floor(Date.now() / 1000)
      const signature = await ctx.step('sign', () =>
        session.walletClient.signTypedData({
          account: session.account,
          ...withdrawRequestTypedData({ chainId: meta.chainId, vault: meta.deployment.contracts.vault, account: session.account, amount, timestamp }),
        })
      )
      const proof = await ctx.step('proof', async () => {
        const p = await requestWithdraw(role, session.account, { amount: amount.toString(), timestamp, signature, relay: delivery === 'relay' })
        checkProof(p, { account: session.account, amount, vault: meta.deployment.contracts.vault, chainId: meta.chainId, role })
        writePendingProof(p)
        ctx.detail('proof', t("nonce {0}，期限 {1}{2}", p.nonce, formatDateTime(dateFromUnixSeconds(p.deadline)) ?? '—', p.replay ? t("（沿用先前的同一張憑證）") : ''))
        return p
      })
      refresh()
      const block = delivery === 'relay' ? await waitRelay(ctx, proof, meta.chainId) : await sendProof(ctx, session, proof)
      clearPendingProof(meta.chainId, meta.deployment.contracts.vault, session.account)
      ctx.mark('sync', 'active')
      const synced = await waitForIndexer(block)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步；稍後會自動更新。"))
      refresh()
      setAmountText('')
    })

  const resume = (proof: WithdrawProof) =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊。"))
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      if (session.account.toLowerCase() !== proof.account.toLowerCase()) throw new FlowError(t("這張出金憑證屬於另一個帳戶。"))
      const used = await session.publicClient.readContract({
        address: proof.vault as Address,
        abi: VAULT_ABI,
        functionName: 'isNonceUsed',
        args: [proof.account as Address, BigInt(proof.nonce)],
      })
      ctx.skip('sign', t("先前已簽署"))
      ctx.skip('proof', t("沿用先前取得的出金憑證"))
      if (used) {
        clearPendingProof(meta.chainId, proof.vault, proof.account)
        ctx.skip('send', t("這張憑證已在鏈上使用過（可能已由代送完成）"))
        return
      }
      const block = await sendProof(ctx, session, proof)
      clearPendingProof(meta.chainId, proof.vault, proof.account)
      ctx.mark('sync', 'active')
      const synced = await waitForIndexer(block)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步；稍後會自動更新。"))
      refresh()
    })

  return (
    <>
      <PageHeader title={t("出金")} />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} walletNotice={false} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <section className="card" aria-labelledby="withdraw-form">
            <div className="card-header">
              <h2 id="withdraw-form" className="card-title">
                {t("出金申請")}</h2>
              <div className="segmented" role="group" aria-label={t("出金身分")}>
                <button type="button" aria-pressed={role === 'user'} onClick={() => setRole('user')} disabled={flow.busy}>
                  {t("使用者")}</button>
                <button type="button" aria-pressed={role === 'provider'} onClick={() => setRole('provider')} disabled={flow.busy}>
                  {t("供應商")}</button>
              </div>
            </div>
            <div className="card-body space-y-5">
              {gate.notice}

              <div className="grid grid-cols-2 gap-4 rounded-lg bg-surface-subtle px-4 py-3 text-sm">
                <div>
                  <p className="label">{t("可出金")}</p>
                  <p className="mt-0.5 font-semibold tabular-nums text-ink">
                    {spendable === null ? <span className="text-text-muted">—</span> : <Usdc value={spendable.toString()} />}
                  </p>
                </div>
                <div>
                  <p className="label">{t("爭議保留")}</p>
                  <p className="mt-0.5 tabular-nums text-text-secondary">
                    <Usdc value={data?.disputeReserved ?? null} />
                  </p>
                </div>
              </div>

              <AmountField
                id="withdraw-amount"
                label={t("金額")}
                value={amountText}
                onChange={setAmountText}
                max={spendable}
                error={amountError}
                hint={minAmount !== null ? t("最低 {0} USDC", formatUsdc(minAmount.toString())) : null}
                disabled={flow.busy}
              />

              <fieldset className="space-y-2">
                <legend className="label mb-1.5">{t("送出方式")}</legend>
                <label className={`flex cursor-pointer gap-3 rounded-[12px] px-3 py-2.5 transition-colors ${delivery === 'self' ? 'bg-brand-soft' : 'bg-surface-subtle hover:bg-surface-muted'}`}>
                  <input type="radio" name="delivery" className="mt-1" checked={delivery === 'self'} onChange={() => setDelivery('self')} disabled={flow.busy} />
                  <span className="text-sm">
                    <span className="font-medium text-ink">{t("以錢包自行送出")}</span>
                    <span className="block text-xs text-text-muted">{t("需要少量 ETH 付 gas")}</span>
                  </span>
                </label>
                <label
                  className={`flex gap-3 rounded-[12px] px-3 py-2.5 transition-colors ${relayEnabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'} ${delivery === 'relay' ? 'bg-brand-soft' : 'bg-surface-subtle hover:bg-surface-muted'}`}
                >
                  <input
                    type="radio"
                    name="delivery"
                    className="mt-1"
                    checked={delivery === 'relay'}
                    onChange={() => setDelivery('relay')}
                    disabled={!relayEnabled || flow.busy}
                  />
                  <span className="text-sm">
                    <span className="font-medium text-ink">{t("Gateway 免費代送（Gasless）")}</span>
                    <span className="block text-xs text-text-muted">
                      {relayEnabled
                        ? t("免費，每日有次數上限")
                        : t("此部署未啟用")}
                    </span>
                  </span>
                </label>
              </fieldset>

              <TxActionButton
                status={flow.status}
                steps={flow.steps}
                wide
                onClick={submit}
                disabled={!gate.ok || flow.busy || amount === null || amountError !== null || amountText === ''}
              >
                <ArrowUpFromLine size={16} aria-hidden />
                {t("簽名並出金")}</TxActionButton>
            </div>
          </section>

          <aside className="space-y-4">
            {pending && flow.status !== 'running' && (
              <div className="card card-body space-y-3">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <Clock size={15} aria-hidden />
                  {t("有一張尚未送出的出金憑證")}</p>
                <p className="text-xs text-text-secondary">
                  {tn(
                    "{0}，期限 {1}。逾期未用時，Gateway 會在鏈上確認後把金額退回可用餘額。",
                    <span className="font-medium tabular-nums text-ink">{formatUsdc(pending.amount)} USDC</span>,
                    formatDateTime(dateFromUnixSeconds(pending.deadline)) ?? '—'
                  )}
                </p>
                <button type="button" className="btn-secondary btn-sm w-full" onClick={() => resume(pending)} disabled={!gate.ok}>
                  {t("以錢包送出這張憑證")}</button>
              </div>
            )}
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
            </div>
            <p className="px-1 text-xs text-text-muted">
              {tn(
                "Gateway 無法使用時，可改用{0}。",
                <Link href="/exit" className="link">
                  {tc('inline', "鏈上退出")}
                </Link>
              )}
            </p>
          </aside>
        </div>
      </div>
    </>
  )
}
