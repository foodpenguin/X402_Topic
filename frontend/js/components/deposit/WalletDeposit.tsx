'use client'

/**
 * 錢包直接入金（同鏈）：授權 Vault 動用恰好這個金額 → Vault.deposit(amount)。
 * 入帳以 Vault 的 Deposit 事件為準；Indexer 依 safe 區塊套用後才計入可用餘額（規格 §7、§10）。
 */
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine } from 'lucide-react'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import TxActionButton from '@/js/components/tx/TxActionButton'
import { ERC20_ABI, VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { formatUsdc } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`

const STEPS = [
  { key: 'check', label: '核對合約與餘額' },
  { key: 'approve', label: '授權 USDC' },
  { key: 'send', label: '送出入金交易' },
  { key: 'sync', label: 'Gateway 入帳' },
]

export default function WalletDeposit() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(STEPS)
  const [amountText, setAmountText] = useState('')

  const usdc = c.meta?.deployment.contracts.usdc ?? null
  const wallet = c.account.mode === 'wallet' ? c.address : null
  const walletBalance = useChainRead<bigint>(
    c.scope && wallet && usdc ? queryKeys.chainAccount(c.scope, wallet, 'wallet-usdc') : null,
    () => readClient(c.meta?.chainId as number).readContract({ address: usdc as Address, abi: ERC20_ABI, functionName: 'balanceOf', args: [wallet as Address] })
  )
  const balance = walletBalance.view.state === 'ready' ? walletBalance.view.data : null

  const amount = parseUsdcInput(amountText)
  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return '請輸入大於 0 的金額，小數最多 6 位。'
    if (balance !== null && amount > balance) return '超過錢包中的 USDC。'
    return null
  }, [amountText, amount, balance])

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError('尚未取得部署資訊。')
      if (amount === null || amountError) throw new FlowError(amountError ?? '請輸入金額。')
      const meta = c.env.meta
      const vault = meta.deployment.contracts.vault as Address
      const session = await getSession(meta.chainId)
      const { usdc: token } = await ctx.step('check', async () => {
        const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts)
        const paused = await session.publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isPaused' })
        if (paused) throw new FlowError('Vault 目前暫停出入金。')
        const bal = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
        if (bal < amount) throw new FlowError(`錢包中只有 ${formatUsdc(bal.toString())} USDC。`)
        return checked
      })
      await ctx.step('approve', async () => {
        const allowance = await session.publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, vault] })
        if (allowance >= amount) {
          ctx.detail('approve', '已有足夠的授權，略過')
          return
        }
        const hash = await session.walletClient.writeContract({ account: session.account, chain: session.chain, address: token, abi: ERC20_ABI, functionName: 'approve', args: [vault, amount] })
        ctx.tx('approve', hash)
        await waitForSuccess(session.publicClient, hash)
        ctx.detail('approve', `授權恰好 ${formatUsdc(amount.toString())} USDC，不做無上限授權`)
      })
      const block = await ctx.step('send', async () => {
        const hash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: vault,
          abi: withErrors(VAULT_ABI),
          functionName: 'deposit',
          args: [amount],
        })
        ctx.tx('send', hash)
        const { blockNumber } = await waitForSuccess(session.publicClient, hash)
        ctx.detail('send', `已在區塊 ${blockNumber.toString()} 確認`)
        return blockNumber
      })
      ctx.mark('sync', 'active', '等待區塊達到 safe finality…')
      const synced = await waitForIndexer(block, 300_000)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? '已計入可用餘額' : '交易已生效；區塊達到 safe finality 後會自動入帳。')
      if (c.scope && c.address) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, c.address, 'wallet-usdc') })
      }
      setAmountText('')
    })

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="card" aria-labelledby="wallet-deposit">
        <div className="card-header">
          <h2 id="wallet-deposit" className="card-title">
            從錢包入金
          </h2>
          <span className="text-xs text-text-muted">需要少量 ETH 支付 gas</span>
        </div>
        <div className="card-body space-y-5">
          {gate.notice}
          <AmountField
            id="deposit-amount"
            label="金額"
            value={amountText}
            onChange={setAmountText}
            max={balance}
            maxLabel="錢包全部"
            error={amountError}
            hint={balance !== null ? `錢包中有 ${formatUsdc(balance.toString())} USDC` : '連接錢包後顯示錢包中的 USDC'}
            disabled={flow.busy}
          />
          <TxActionButton
            status={flow.status}
            steps={flow.steps}
            wide
            celebrate="coin"
            onClick={submit}
            disabled={!gate.ok || flow.busy || amount === null || amountError !== null}
          >
            <ArrowDownToLine size={16} aria-hidden />
            授權並入金
          </TxActionButton>
        </div>
      </section>
      <aside className="card card-body">
        <p className="mb-3 text-sm font-medium text-ink">進度</p>
        <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
      </aside>
    </div>
  )
}
