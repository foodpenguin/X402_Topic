'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 替代理入金（規劃 §4.4）：擁有者的錢包簽名，`Vault.depositFor(agent, amount)`。
 *
 * 步驟分開顯示，前一步完成不代表後一步完成：
 *   核對（合約彼此一致、擁有者的 USDC 夠、讀得到代理的帳本）→ 授權（只授權恰好的金額）→ 送出（錢包簽名並送出）→
 *   交易確認（區塊上鏈）→ 帳本已反映（輪詢代理的 /balance 直到總額增加，Indexer 已套用）。
 * 帳本逾時不是失敗：交易已確認，只是 Gateway 尚未同步，畫面標為等待中。
 * 送出前顯示受益人（代理的名稱與地址），並要求勾選「我確認受益人是這個代理」：depositFor 記入受益人的餘額，
 * 地址貼錯就是入到別人的帳本。
 */
import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine } from 'lucide-react'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { AddressText } from '@/js/components/ui/primitives'
import { fetchUserBalance } from '@/libs/api/endpoints'
import { ledgerTotal, waitForLedger, type AgentEntry } from '@/libs/agents'
import { ERC20_ABI, VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { formatUsdc } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import type { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`
type ConsoleState = ReturnType<typeof useConsole>

const STEPS = lazy(() => [
  { key: 'check', label: t("核對合約與餘額") },
  { key: 'approve', label: t("授權 USDC") },
  { key: 'send', label: t("送出入金交易") },
  { key: 'confirm', label: t("交易確認") },
  { key: 'sync', label: t("Gateway 帳本已反映") },
])

export default function FundAgentCard({
  c,
  agents,
  target,
  onTarget,
}: {
  c: ConsoleState
  agents: AgentEntry[]
  target: string | null
  onTarget: (address: string | null) => void
}) {
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  const [amountText, setAmountText] = useState('')
  const [confirmed, setConfirmed] = useState(false)

  const agent = agents.find((a) => a.address.toLowerCase() === target?.toLowerCase()) ?? null
  // 換一個受益人就要重新確認
  useEffect(() => setConfirmed(false), [agent?.address])

  const usdc = c.deployment?.contracts.usdc ?? null
  const owner = c.account.mode === 'wallet' ? c.address : null
  const ownerBalance = useChainRead<bigint>(
    c.chainScope && owner && usdc && c.deployment ? queryKeys.chainAccount(c.chainScope, owner, 'wallet-usdc') : null,
    () => readClient(c.deployment!.chainId).readContract({ address: usdc as Address, abi: ERC20_ABI, functionName: 'balanceOf', args: [owner as Address] })
  )
  const balance = ownerBalance.view.state === 'ready' ? ownerBalance.view.data : null

  const amount = parseUsdcInput(amountText)
  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (balance !== null && amount > balance) return t("超過你的錢包中的 USDC。")
    return null
  }, [amountText, amount, balance])

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊。"))
      if (!agent) throw new FlowError(t("請先選擇要入金的代理。"))
      if (!confirmed) throw new FlowError(t("請先確認受益人是這個代理。"))
      if (amount === null || amountError) throw new FlowError(amountError ?? t("請輸入金額。"))
      const meta = c.env.meta
      const vault = meta.deployment.contracts.vault as Address
      const beneficiary = agent.address as Address
      const session = await getSession(meta.chainId)

      const { usdc: token, before } = await ctx.step('check', async () => {
        const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts)
        const bal = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
        if (bal < amount) throw new FlowError(t("你的錢包中只有 {0} USDC。", formatUsdc(bal.toString())))
        // 入金前先記下代理的帳本總額：之後以它判斷「帳本已反映」
        let ledger: bigint | null
        try {
          ledger = ledgerTotal(await fetchUserBalance(agent.address))
        } catch {
          throw new FlowError(t("讀不到代理目前的帳本餘額（Gateway 無法連線），沒有送出任何交易。"))
        }
        if (ledger === null) throw new FlowError(t("Gateway 沒有回報代理的帳本餘額，沒有送出任何交易。"))
        ctx.detail('check', t("受益人：{0}（{1}）", agent.label, agent.address))
        return { usdc: checked.usdc, before: ledger }
      })

      await ctx.step('approve', async () => {
        const allowance = await session.publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, vault] })
        if (allowance >= amount) {
          ctx.detail('approve', t("已有足夠的授權，略過"))
          return
        }
        const hash = await session.walletClient.writeContract({ account: session.account, chain: session.chain, address: token, abi: ERC20_ABI, functionName: 'approve', args: [vault, amount] })
        ctx.tx('approve', hash)
        await waitForSuccess(session.publicClient, hash)
        ctx.detail('approve', t("授權恰好 {0} USDC，不做無上限授權", formatUsdc(amount.toString())))
      })

      const hash = await ctx.step('send', async () => {
        const txHash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: vault,
          abi: withErrors(VAULT_ABI),
          functionName: 'depositFor',
          args: [beneficiary, amount],
        })
        ctx.tx('send', txHash)
        ctx.detail('send', t("交易已送出，等待區塊確認…"))
        return txHash
      })

      await ctx.step('confirm', async () => {
        const { blockNumber } = await waitForSuccess(session.publicClient, hash)
        ctx.detail('confirm', t("已在區塊 {0} 確認", blockNumber.toString()))
      })

      ctx.mark('sync', 'active', t("等待 Gateway 的帳本反映…"))
      const reflected = await waitForLedger({
        before,
        amount,
        read: async () => ledgerTotal(await fetchUserBalance(agent.address)),
      })
      ctx.mark('sync', reflected ? 'done' : 'pending', reflected ? t("代理的帳本餘額已增加") : t("交易已確認，等待 Gateway 同步。區塊達到 safe finality 後帳本會自動更新，不需要重送。"))
      if (c.scope) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, agent.address) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.userTransactions(c.scope, agent.address, 1, 1) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, agent.address, 'wallet-usdc') })
      }
      if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, c.address, 'wallet-usdc') })
      setAmountText('')
      setConfirmed(false)
    })

  const ready = gate.ok && agent !== null && confirmed && amount !== null && amountError === null && !flow.busy

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="fund-agent" id="fund-agent-card">
        <div className="card-header">
          <h2 id="fund-agent" className="card-title">
            {t("替代理入金")}
          </h2>
          <span className="text-xs text-text-muted">{t("你的錢包簽名 · 需要少量 ETH 支付 gas")}</span>
        </div>
        <div className="card-body space-y-5">
          {gate.notice}
          {agents.length === 0 ? (
            <p className="text-sm text-text-muted">{t("先在上方登記代理，才能替它入金。")}</p>
          ) : (
            <>
              <div className="space-y-1.5">
                <label htmlFor="fund-target" className="label">
                  {t("代理")}
                </label>
                <select id="fund-target" className="input" value={agent?.address ?? ''} onChange={(event) => onTarget(event.target.value || null)} disabled={flow.busy}>
                  <option value="">{t("選擇代理")}</option>
                  {agents.map((a) => (
                    <option key={a.address} value={a.address}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </div>
              {agent && (
                <div className="rounded-[12px] bg-surface-subtle px-4 py-3 text-sm">
                  <p className="label">{t("受益人")}</p>
                  <p className="mt-1 font-medium text-ink">{agent.label}</p>
                  <AddressText address={agent.address} full />
                  <p className="mt-2 text-xs text-text-muted">{t("USDC 由你的錢包支付，記入這個地址在 Vault 的帳本餘額。協議不會替你確認這個地址是不是你的代理。")}</p>
                </div>
              )}
              <AmountField
                id="fund-amount"
                label={t("金額")}
                value={amountText}
                onChange={setAmountText}
                max={balance}
                maxLabel={t("錢包全部")}
                error={amountError}
                hint={balance !== null ? t("你的錢包中有 {0} USDC", formatUsdc(balance.toString())) : t("連接錢包後顯示你的錢包中的 USDC")}
                disabled={flow.busy}
              />
              <label className="flex items-start gap-2 text-sm text-ink">
                <input type="checkbox" className="mt-1" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} disabled={flow.busy || !agent} />
                <span>{t("我確認受益人是這個代理")}</span>
              </label>
              <TxActionButton status={flow.status} steps={flow.steps} wide celebrate="coin" onClick={submit} disabled={!ready}>
                <ArrowDownToLine size={16} aria-hidden />
                {t("授權並替代理入金")}
              </TxActionButton>
            </>
          )}
        </div>
      </section>
      <aside className="card card-body">
        <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
        <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
      </aside>
    </div>
  )
}
