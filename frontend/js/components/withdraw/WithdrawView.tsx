'use client'

/**
 * 出金（規格 v3 §4、§7、§13.3）。
 *
 *   1. 帳戶本人簽署 WithdrawRequest{account, amount, timestamp}
 *   2. Gateway 鎖定帳戶、核對鏈上可動用額後簽出 WithdrawProof（帳本：可用 → 出金處理中）
 *   3. 帳戶自行送出 Vault.userWithdraw／providerWithdraw，或由 Gateway 免費代送（Vault 另驗證步驟 1 的簽名）
 *   4. Indexer 套用 Withdrawn 事件後，Gateway 帳本銷帳
 *
 * 使用者與供應商在 Vault 中是同一個餘額（§7）；身分只決定呼叫哪個函式與紀錄類型。
 * Gateway 不可用時無法取得新的 proof，請改用「鏈上退出」（Exit）；本機已保存、尚未送出的 proof 仍可直接送出
 * （有釘選部署位址時，Gateway 停機也可以，合約位址改用釘選值；FIX_PLAN FP-2）。
 *
 * 未送出的 proof 依身分與 withdrawalId 分開保存，可同時有多張（F-6）。代送回報 CONFIRMED 後以公開 RPC 取收據，
 * 節點還沒看到時顯示「已確認，等待節點同步」而不是失敗（F-5）；代送逾時先在鏈上查 isNonceUsed 才提供自行送出。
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
import { Usdc } from '@/js/components/ui/primitives'
import { fetchRelayRequest, requestWithdraw, type AccountRole, type WithdrawProof } from '@/libs/api/funds'
import { featureAccess } from '@/libs/environment'
import { VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, parseAmount } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { useUserBalance } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess, type FlowContext, type WalletSession } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { clearPendingProof, readPendingProofs, writePendingProof } from '@/libs/pending-withdraw'
import { signatureTimestamp, withdrawRequestTypedData } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'
import { pollRelay, sameAddress, waitForRelayedReceipt } from '@/libs/relay'

type Address = `0x${string}`
type Delivery = 'self' | 'relay'

function steps(delivery: Delivery) {
  return [
    { key: 'sign', label: '簽署出金申請' },
    { key: 'proof', label: 'Gateway 簽出出金憑證' },
    { key: 'send', label: delivery === 'relay' ? 'Gateway 代送出金交易' : '送出出金交易' },
    { key: 'sync', label: 'Gateway 同步' },
  ]
}

/** 核對 Gateway 回傳的 proof 就是這次申請的內容，不符就不送出。 */
function checkProof(proof: WithdrawProof, expect: { account: string; amount: bigint; vault: string; chainId: number; role: AccountRole }) {
  const problems: string[] = []
  if (proof.account.toLowerCase() !== expect.account.toLowerCase()) problems.push('帳戶')
  if (parseAmount(proof.amount) !== expect.amount) problems.push('金額')
  if (proof.vault.toLowerCase() !== expect.vault.toLowerCase()) problems.push('Vault')
  if (proof.chainId !== expect.chainId) problems.push('鏈')
  if (proof.method !== (expect.role === 'provider' ? 'providerWithdraw' : 'userWithdraw')) problems.push('出金函式')
  if (problems.length > 0) throw new FlowError(`Gateway 回傳的出金憑證與申請內容不符（${problems.join('、')}），沒有送出交易。`)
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
    ctx.detail('send', '交易已送出，等待區塊確認…')
    const { blockNumber } = await waitForSuccess(session.publicClient, hash)
    ctx.detail('send', `已在區塊 ${blockNumber.toString()} 確認`)
    return blockNumber
  })
}

/** 這張 proof 的 nonce 是否已在鏈上使用；RPC 讀不到時回傳 null（未知）。 */
async function nonceUsed(chainId: number, proof: WithdrawProof): Promise<boolean | null> {
  try {
    return await readClient(chainId).readContract({
      address: proof.vault as Address,
      abi: VAULT_ABI,
      functionName: 'isNonceUsed',
      args: [proof.account as Address, BigInt(proof.nonce)],
    })
  } catch {
    return null
  }
}

/**
 * 等待 Gateway 代送。回傳交易所在區塊；代送已確認但公開節點還查不到收據時回傳 null（不是失敗）。
 * 失敗或逾時前先在鏈上查 nonce：已使用代表款項已出，不能再提供「自行送出」。
 */
async function waitRelay(ctx: FlowContext, proof: WithdrawProof, chainId: number): Promise<bigint | null> {
  return ctx.step('send', async () => {
    if (!proof.relay) throw new FlowError('Gateway 沒有建立代送請求。出金憑證仍有效，可改為自行送出。')
    const requestId = proof.relay.requestId
    const outcome = await pollRelay({
      fetch: () => fetchRelayRequest(requestId),
      isDone: (r) => r.status === 'CONFIRMED' && (r.withdrawal?.txHash ?? r.txHash) !== null,
      onUpdate: (r) => {
        ctx.detail('send', `代送狀態：${r.status}`)
        const txHash = r.withdrawal?.txHash ?? r.txHash
        if (txHash) ctx.tx('send', txHash)
      },
    })
    if (outcome.kind === 'confirmed') {
      const txHash = (outcome.request.withdrawal?.txHash ?? outcome.request.txHash) as string
      const receipt = await waitForRelayedReceipt(readClient(chainId), txHash)
      if (receipt === null) {
        ctx.detail('send', '代送已確認，等待節點同步收據（公開節點還沒看到這筆交易）')
        return null
      }
      if (receipt.status !== 'success') throw new FlowError('代送交易執行失敗。出金憑證在期限內仍可自行送出。')
      return receipt.blockNumber
    }
    const used = await nonceUsed(chainId, proof)
    if (used === true) {
      ctx.detail('send', '這張憑證已在鏈上使用（代送已完成），等待節點與 Gateway 同步')
      return null
    }
    if (outcome.kind === 'failed') {
      const r = outcome.request
      throw new FlowError(`代送沒有完成（${r.status}${r.lastError ? `：${r.lastError.slice(0, 120)}` : ''}）。出金憑證在期限內仍可自行送出。`)
    }
    if (used === false) throw new FlowError('代送等待逾時；這張憑證尚未在鏈上使用，期限內可改為自行送出。')
    throw new FlowError('代送等待逾時，且暫時無法在鏈上確認是否已送出。請稍後再回來查看；送出前頁面會先在鏈上確認。')
  })
}

const ROLE_LABEL: Record<AccountRole, string> = { user: '使用者', provider: '供應商' }

export default function WithdrawView() {
  const c = useConsole()
  const params = useSearchParams()
  const queryClient = useQueryClient()
  const gate = useActionGate(c.env, c.account)
  // 續送已保存的 proof 不需要 Gateway（Gateway 停機且有釘選時仍可用）
  const resumeGate = useActionGate(c.env, c.account, 'withdraw-resume')
  const getSession = useWalletSession()

  const [role, setRole] = useState<AccountRole>(params?.get('role') === 'provider' ? 'provider' : 'user')
  const [amountText, setAmountText] = useState('')
  const [delivery, setDelivery] = useState<Delivery>('self')
  const flow = useTxFlow(steps(delivery))
  const [pending, setPending] = useState<WithdrawProof[]>([])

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
    if (amount === null) return '請輸入正數，小數最多 6 位。'
    if (amount <= BigInt(0)) return '金額必須大於 0。'
    if (minAmount !== null && amount < minAmount) return `最低出金金額為 ${formatUsdc(minAmount.toString())} USDC。`
    if (spendable !== null && amount > spendable) return '超過可出金的餘額。'
    return null
  }, [amountText, amount, minAmount, spendable])

  useEffect(() => {
    if (!relayEnabled) setDelivery('self')
  }, [relayEnabled])
  // 換送出方式時，進度步驟的文字跟著換（流程執行中不會重設）
  const resetFlow = flow.reset
  useEffect(() => resetFlow(), [delivery, resetFlow])

  // 本機紀錄中尚未送出的出金憑證（換帳戶或部署時重新讀取）；Gateway 停機時用釘選的部署
  const vault = c.deployment?.contracts.vault ?? null
  const chainId = c.deployment?.chainId ?? null
  const wallet = c.account.mode === 'wallet' ? c.address : null
  useEffect(() => {
    if (!vault || !chainId || !wallet) return setPending([])
    // proof 的期限是鏈上時間：以 /meta 的 serverTime 校正本機時鐘（Gateway 無法使用時退回本機時間）
    const nowSec = signatureTimestamp(c.meta, Date.now())
    setPending(readPendingProofs(chainId, vault, wallet).filter((proof) => proof.deadline > nowSec))
  }, [vault, chainId, wallet, flow.status])

  const refresh = () => {
    if (c.scope && c.address) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.userTransactions(c.scope, c.address, 1, 8).slice(0, 6) })
    }
  }

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError('尚未取得部署資訊。')
      if (amount === null || amountError) throw new FlowError(amountError ?? '請輸入金額。')
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts)
      const paused = await session.publicClient.readContract({ address: meta.deployment.contracts.vault as Address, abi: VAULT_ABI, functionName: 'isPaused' })
      if (paused) throw new FlowError('Vault 目前暫停出入金，出金暫時無法進行。逐筆結算與 Exit 不受影響，可改用鏈上退出。')

      // 以 /meta 的 serverTime 校正本機時鐘（F-3）
      const timestamp = signatureTimestamp(meta, Date.now())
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
        ctx.detail('proof', `nonce ${p.nonce}，期限 ${formatDateTime(dateFromUnixSeconds(p.deadline)) ?? '—'}${p.replay ? '（沿用先前的同一張憑證）' : ''}`)
        return p
      })
      refresh()
      const block = delivery === 'relay' ? await waitRelay(ctx, proof, meta.chainId) : await sendProof(ctx, session, proof)
      clearPendingProof(proof)
      setAmountText('')
      if (block === null) {
        ctx.mark('sync', 'pending', '已確認，等待節點同步；餘額稍後會自動更新。')
        refresh()
        return
      }
      ctx.mark('sync', 'active')
      const synced = await waitForIndexer(block)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : '交易已生效，Gateway 尚未同步；稍後會自動更新。')
      refresh()
    })

  const resume = (proof: WithdrawProof) =>
    flow.run(async (ctx) => {
      const access = featureAccess(c.env, 'withdraw-resume')
      if (!access.ok) throw new FlowError(access.message)
      const deployment = access.deployment
      // 本機保存的 proof 必須屬於目前的部署（有釘選時即釘選的 Vault），否則不送出
      if (proof.chainId !== deployment.chainId || !sameAddress(proof.vault, deployment.contracts.vault)) {
        throw new FlowError('這張出金憑證屬於另一個部署，沒有送出。')
      }
      const session = await getSession(deployment.chainId)
      if (!sameAddress(session.account, proof.account)) throw new FlowError('這張出金憑證屬於另一個帳戶。')
      const used = await session.publicClient.readContract({
        address: proof.vault as Address,
        abi: VAULT_ABI,
        functionName: 'isNonceUsed',
        args: [proof.account as Address, BigInt(proof.nonce)],
      })
      ctx.skip('sign', '先前已簽署')
      ctx.skip('proof', '沿用先前取得的出金憑證')
      if (used) {
        clearPendingProof(proof)
        ctx.skip('send', '這張憑證已在鏈上使用過（可能已由代送完成）')
        return
      }
      const block = await sendProof(ctx, session, proof)
      clearPendingProof(proof)
      if (deployment.offline) {
        ctx.skip('sync', 'Gateway 無法使用，略過同步；Gateway 恢復後帳本會依鏈上事件銷帳')
        return
      }
      ctx.mark('sync', 'active')
      const synced = await waitForIndexer(block)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : '交易已生效，Gateway 尚未同步；稍後會自動更新。')
      refresh()
    })

  return (
    <>
      <PageHeader title="出金" />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} walletNotice={false} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <section className="card" aria-labelledby="withdraw-form">
            <div className="card-header">
              <h2 id="withdraw-form" className="card-title">
                出金申請
              </h2>
              <div className="segmented" role="group" aria-label="出金身分">
                <button type="button" aria-pressed={role === 'user'} onClick={() => setRole('user')} disabled={flow.busy}>
                  使用者
                </button>
                <button type="button" aria-pressed={role === 'provider'} onClick={() => setRole('provider')} disabled={flow.busy}>
                  供應商
                </button>
              </div>
            </div>
            <div className="card-body space-y-5">
              {gate.notice}

              <div className="grid grid-cols-2 gap-4 rounded-lg bg-surface-subtle px-4 py-3 text-sm">
                <div>
                  <p className="label">可出金</p>
                  <p className="mt-0.5 font-semibold tabular-nums text-ink">
                    {spendable === null ? <span className="text-text-muted">—</span> : <Usdc value={spendable.toString()} />}
                  </p>
                </div>
                <div>
                  <p className="label">爭議保留</p>
                  <p className="mt-0.5 tabular-nums text-text-secondary">
                    <Usdc value={data?.disputeReserved ?? null} />
                  </p>
                </div>
              </div>

              <AmountField
                id="withdraw-amount"
                label="金額"
                value={amountText}
                onChange={setAmountText}
                max={spendable}
                error={amountError}
                hint={minAmount !== null ? `最低 ${formatUsdc(minAmount.toString())} USDC` : null}
                disabled={flow.busy}
              />

              <fieldset className="space-y-2">
                <legend className="label mb-1.5">送出方式</legend>
                <label className={`flex cursor-pointer gap-3 rounded-lg border px-3 py-2.5 ${delivery === 'self' ? 'border-ink' : 'border-line'}`}>
                  <input type="radio" name="delivery" className="mt-1" checked={delivery === 'self'} onChange={() => setDelivery('self')} disabled={flow.busy} />
                  <span className="text-sm">
                    <span className="font-medium text-ink">以錢包自行送出</span>
                    <span className="block text-xs text-text-muted">需要少量 ETH 付 gas</span>
                  </span>
                </label>
                <label
                  className={`flex gap-3 rounded-lg border px-3 py-2.5 ${relayEnabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'} ${delivery === 'relay' ? 'border-ink' : 'border-line'}`}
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
                    <span className="font-medium text-ink">Gateway 免費代送（Gasless）</span>
                    <span className="block text-xs text-text-muted">
                      {relayEnabled
                        ? '免費，每日有次數上限'
                        : '此部署未啟用'}
                    </span>
                  </span>
                </label>
              </fieldset>

              <button
                type="button"
                className="btn-primary w-full"
                onClick={submit}
                disabled={!gate.ok || flow.busy || amount === null || amountError !== null || amountText === ''}
              >
                <ArrowUpFromLine size={16} aria-hidden />
                {flow.busy ? '處理中…' : '簽名並出金'}
              </button>
            </div>
          </section>

          <aside className="space-y-4">
            {pending.length > 0 && flow.status !== 'running' && (
              <div className="card card-body space-y-3">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <Clock size={15} aria-hidden />
                  {pending.length === 1 ? '有一張尚未送出的出金憑證' : `有 ${pending.length} 張尚未送出的出金憑證`}
                </p>
                <p className="text-xs text-text-secondary">逾期未用時，Gateway 會在鏈上確認後把金額退回可用餘額。送出前會先在鏈上確認這張憑證還沒被使用。</p>
                <ul className="space-y-3">
                  {pending.map((proof) => (
                    <li key={`${proof.role}:${proof.withdrawalId}`} className="space-y-1.5 border-t border-line pt-3 first:border-t-0 first:pt-0">
                      <p className="text-xs text-text-secondary">
                        {ROLE_LABEL[proof.role]} · <span className="font-medium tabular-nums text-ink">{formatUsdc(proof.amount)} USDC</span>，期限{' '}
                        {formatDateTime(dateFromUnixSeconds(proof.deadline)) ?? '—'}
                      </p>
                      <button type="button" className="btn-secondary btn-sm w-full" onClick={() => resume(proof)} disabled={!resumeGate.ok}>
                        以錢包送出這張憑證
                      </button>
                    </li>
                  ))}
                </ul>
                {!resumeGate.ok && resumeGate.notice}
              </div>
            )}
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">進度</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
            </div>
            <p className="px-1 text-xs text-text-muted">
              Gateway 無法使用時，可改用{' '}
              <Link href="/exit" className="link">
                鏈上退出
              </Link>
              。
            </p>
          </aside>
        </div>
      </div>
    </>
  )
}
