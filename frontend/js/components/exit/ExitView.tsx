'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 鏈上退出（Exit，規格 v3 §3「Exit 與結算」）：Gateway 不配合或不可用時，使用者不經 Gateway 取回資金。
 *
 *   發起 requestExit(amount)：amount 不得超過 Vault 中當下的可用餘額
 *   等待 Exit 視窗 = MAX_MACAROON_TTL + challengePeriod（> 4 小時）：發起前簽發的憑證都能在這段時間內結算完畢
 *   finalizeExit()：支付 min(claimable, 可用餘額 − 已挑戰總額)，不需要 Gateway 的簽名
 *
 * 狀態直接讀鏈（ExitManager.getExit），不依賴 Gateway；Gateway 的鏡像紀錄只作為歷史清單。
 */
import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CircleCheck, Hourglass, LogOut, X } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import { StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { EXIT_MANAGER_ABI, VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { dateFromUnixSeconds, formatDateTime, formatUsdc } from '@/libs/format'
import { relativeTime } from '@/libs/credentials'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useConsole } from '@/libs/hooks/useConsole'
import { useUserExits } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { exitPhase, type ExitPhase } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`

interface ChainExit {
  exitId: bigint
  amount: bigint
  claimable: bigint
  requestedAt: number
  claimableAt: number
  status: number
  window: number
  available: bigint
  challenged: bigint
}

type Action = 'request' | 'finalize' | 'cancel'

const ACTION_STEPS: Record<Action, { key: string; label: string }[]> = lazy(() => ({
  request: [
    { key: 'check', label: t("核對合約與餘額") },
    { key: 'send', label: t("送出 Exit 交易") },
    { key: 'sync', label: t("Gateway 同步") },
  ],
  finalize: [
    { key: 'check', label: t("確認可領取") },
    { key: 'send', label: t("送出領取交易") },
    { key: 'sync', label: t("Gateway 同步") },
  ],
  cancel: [
    { key: 'check', label: t("核對 Exit") },
    { key: 'send', label: t("送出取消交易") },
    { key: 'sync', label: t("Gateway 同步") },
  ],
}))

const phaseInfo: Record<ExitPhase, { label: string; tone: 'neutral' | 'warning' | 'success' | 'info' }> = lazy(() => ({
  none: { label: t("沒有進行中的 Exit"), tone: 'neutral' },
  waiting: { label: t("挑戰期中"), tone: 'warning' },
  claimable: { label: t("可以領取"), tone: 'success' },
  finalized: { label: t("已領取"), tone: 'neutral' },
  cancelled: { label: t("已取消"), tone: 'neutral' },
  unknown: { label: t("狀態未知"), tone: 'neutral' },
}))

function formatDuration(sec: number): string {
  if (sec <= 0) return t("0 分")
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return [d ? t("{0} 天", d) : '', h ? t("{0} 小時", h) : '', !d && m ? t("{0} 分", m) : ''].filter(Boolean).join(' ') || t("不到 1 分")
}

export default function ExitView() {
  const c = useConsole()
  const queryClient = useQueryClient()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const [action, setAction] = useState<Action>('request')
  const flow = useTxFlow(ACTION_STEPS[action])
  const [amountText, setAmountText] = useState('')

  const exitManager = c.meta?.deployment.contracts.exitManager ?? null
  const vault = c.meta?.deployment.contracts.vault ?? null
  const chainId = c.meta?.chainId ?? null

  const chainExit = useChainRead<ChainExit>(
    c.scope && c.address && exitManager ? queryKeys.chainAccount(c.scope, c.address, 'exit') : null,
    async () => {
      const reader = readClient(chainId as number)
      const account = c.address as Address
      const [exit, window, available] = await Promise.all([
        reader.readContract({ address: exitManager as Address, abi: EXIT_MANAGER_ABI, functionName: 'getExit', args: [account] }),
        reader.readContract({ address: exitManager as Address, abi: EXIT_MANAGER_ABI, functionName: 'getExitWindow' }),
        reader.readContract({ address: vault as Address, abi: VAULT_ABI, functionName: 'getAvailableBalance', args: [account] }),
      ])
      const challenged =
        exit.exitId > BigInt(0)
          ? await reader.readContract({ address: exitManager as Address, abi: EXIT_MANAGER_ABI, functionName: 'getChallengedTotal', args: [exit.exitId] })
          : BigInt(0)
      return {
        exitId: exit.exitId,
        amount: exit.amount,
        claimable: exit.claimable,
        requestedAt: Number(exit.requestedAt),
        claimableAt: Number(exit.claimableAt),
        status: Number(exit.status),
        window: Number(window),
        available,
        challenged,
      }
    }
  )
  const history = useUserExits(c.scope, c.address)

  const ex = chainExit.view.state === 'ready' ? chainExit.view.data : null
  const phase: ExitPhase = ex ? exitPhase(ex.status, ex.claimableAt, c.nowSec) : 'unknown'
  const active = phase === 'waiting' || phase === 'claimable'
  const amount = parseUsdcInput(amountText)
  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (ex && amount > ex.available) return t("超過 Vault 中目前的可用餘額。")
    return null
  }, [amountText, amount, ex])

  const expectedPayout = ex
    ? (() => {
        const free = ex.available > ex.challenged ? ex.available - ex.challenged : BigInt(0)
        return ex.claimable < free ? ex.claimable : free
      })()
    : null

  const refresh = () => {
    if (!c.scope || !c.address) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, c.address, 'exit') })
    void queryClient.invalidateQueries({ queryKey: queryKeys.userExits(c.scope, c.address) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
  }

  const execute = (which: Action) => {
    setAction(which)
    void flow.run(async (ctx) => {
          if (c.env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊。"))
          const meta = c.env.meta
          const em = meta.deployment.contracts.exitManager as Address | null
          if (!em) throw new FlowError(t("此部署沒有回報 ExitManager 位址。"))
          const session = await getSession(meta.chainId)
          await ctx.step('check', async () => {
            await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { exitManager: true })
            const current = await session.publicClient.readContract({ address: em, abi: EXIT_MANAGER_ABI, functionName: 'getExit', args: [session.account] })
            const p = exitPhase(Number(current.status), Number(current.claimableAt), Math.floor(Date.now() / 1000))
            if (which === 'request' && (p === 'waiting' || p === 'claimable')) throw new FlowError(t("已經有進行中的 Exit。"))
            if (which === 'finalize' && p !== 'claimable') throw new FlowError(t("尚未到可領取時間，或沒有進行中的 Exit。"))
            if (which === 'cancel' && p !== 'waiting' && p !== 'claimable') throw new FlowError(t("沒有進行中的 Exit。"))
            if (which === 'request') {
              if (amount === null || amount <= BigInt(0)) throw new FlowError(t("請輸入金額。"))
              const avail = await session.publicClient.readContract({
                address: meta.deployment.contracts.vault as Address,
                abi: VAULT_ABI,
                functionName: 'getAvailableBalance',
                args: [session.account],
              })
              if (amount > avail) throw new FlowError(t("超過 Vault 中目前的可用餘額（{0} USDC）。", formatUsdc(avail.toString())))
            }
          })
          const block = await ctx.step('send', async () => {
            const common = { account: session.account, chain: session.chain, address: em, abi: withErrors(EXIT_MANAGER_ABI) } as const
            const hash =
              which === 'request'
                ? await session.walletClient.writeContract({ ...common, functionName: 'requestExit', args: [amount as bigint] })
                : which === 'finalize'
                  ? await session.walletClient.writeContract({ ...common, functionName: 'finalizeExit' })
                  : await session.walletClient.writeContract({ ...common, functionName: 'cancelExit' })
            ctx.tx('send', hash)
            ctx.detail('send', t("交易已送出，等待區塊確認…"))
            const { blockNumber } = await waitForSuccess(session.publicClient, hash)
            ctx.detail('send', t("已在區塊 {0} 確認", blockNumber.toString()))
            return blockNumber
          })
          refresh()
          ctx.mark('sync', 'active')
          const synced = await waitForIndexer(block)
          ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已在鏈上生效；Gateway 尚未同步（Gateway 失聯時不影響 Exit 本身）。"))
          refresh()
          if (which === 'request') setAmountText('')
        }, ACTION_STEPS[which])
  }

  const remaining = ex && phase === 'waiting' ? ex.claimableAt - c.nowSec : 0
  const progress = ex && ex.window > 0 && phase === 'waiting' ? Math.min(100, Math.max(0, ((c.nowSec - ex.requestedAt) / ex.window) * 100)) : phase === 'claimable' ? 100 : 0

  return (
    <>
      <PageHeader
        title={t("鏈上退出（Exit）")}
        description={t("不經 Gateway，直接向合約領回餘額。")}
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} walletNotice={false} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="space-y-6">
            {/* 目前狀態（直接讀鏈） */}
            <section className="card" aria-labelledby="exit-status">
              <div className="card-header">
                <h2 id="exit-status" className="card-title">
                  {t("目前狀態")}</h2>
                {ex && <StatusBadge tone={phaseInfo[phase].tone}>{phaseInfo[phase].label}</StatusBadge>}
              </div>
              <div className="card-body space-y-5">
                {!exitManager && c.env.status === 'ready' && <p className="text-sm text-text-muted">{t("此部署沒有回報 ExitManager 位址，無法使用 Exit。")}</p>}
                {chainExit.view.state === 'loading' && <div className="skeleton h-20 w-full" />}
                {chainExit.view.state === 'idle' && !c.waiting && (c.address ? <p className="text-sm text-text-muted">{c.idleMessage}</p> : gate.notice)}
                <QueryFootnote view={chainExit.view} retry={chainExit.retry} />

                {ex && (
                  <>
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                      <div>
                        <p className="label">{t("Vault 可用餘額（鏈上）")}</p>
                        <p className="mt-0.5 font-semibold tabular-nums text-ink">{formatUsdc(ex.available.toString())} USDC</p>
                      </div>
                      <div>
                        <p className="label">{t("Exit 視窗")}</p>
                        <p className="mt-0.5 tabular-nums text-ink">{formatDuration(ex.window)}</p>
                      </div>
                      {active && (
                        <div>
                          <p className="label">{t("申報金額")}</p>
                          <p className="mt-0.5 tabular-nums text-ink">{formatUsdc(ex.amount.toString())} USDC</p>
                        </div>
                      )}
                    </div>

                    {active && (
                      <div className="space-y-2">
                        <div className="flex items-baseline justify-between text-xs text-text-muted">
                          <span>{t("發起於")} {formatDateTime(dateFromUnixSeconds(ex.requestedAt)) ?? '—'}</span>
                          <span>{t("可領取")} {formatDateTime(dateFromUnixSeconds(ex.claimableAt)) ?? '—'}</span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="progressbar" aria-valuenow={Math.round(progress)} aria-valuemin={0} aria-valuemax={100}>
                          <div className={`h-full rounded-full ${phase === 'claimable' ? 'bg-emerald-600' : 'bg-ink'}`} style={{ width: `${progress}%` }} />
                        </div>
                        <p className="flex items-center gap-2 text-sm text-ink">
                          {phase === 'waiting' ? (
                            <>
                              <Hourglass size={15} aria-hidden /> {t("還需 {0}", formatDuration(remaining))}
                              <span className="text-xs text-text-muted">{t("（")}{relativeTime(ex.claimableAt, c.nowSec) ?? ''}{t("）")}</span>
                            </>
                          ) : (
                            <>
                              <CircleCheck size={15} className="text-emerald-600" aria-hidden />  {t("已可領取，預計領回")}{' '}
                              <span className="font-semibold tabular-nums">{formatUsdc((expectedPayout ?? BigInt(0)).toString())} USDC</span>
                            </>
                          )}
                        </p>
                        {ex.challenged > BigInt(0) && (
                          <p className="text-xs text-amber-800">
                            {t("有 {0} USDC 被挑戰（仍可能被結算的圈存），領取時會保留在 Vault，之後可再出金或 Exit。", formatUsdc(ex.challenged.toString()))}</p>
                        )}
                      </div>
                    )}

                    {active ? (
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => execute('finalize')}
                          disabled={!gate.ok || flow.busy || phase !== 'claimable'}
                        >
                          <LogOut size={16} aria-hidden />
                          {t("領取")}</button>
                        <button type="button" className="btn-secondary" onClick={() => execute('cancel')} disabled={!gate.ok || flow.busy}>
                          <X size={16} aria-hidden />
                          {t("取消 Exit")}</button>
                      </div>
                    ) : (
                      <div className="space-y-4 border-t border-line pt-5">
                        <AmountField
                          id="exit-amount"
                          label={t("退出金額")}
                          value={amountText}
                          onChange={setAmountText}
                          max={ex.available}
                          error={amountError}
                          hint={t("進行中暫停簽發新憑證與出金")}
                          disabled={flow.busy}
                        />
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => execute('request')}
                          disabled={!gate.ok || flow.busy || amount === null || amountError !== null}
                        >
                          <LogOut size={16} aria-hidden />
                          {t("發起 Exit")}</button>
                      </div>
                    )}
                    {gate.notice}
                  </>
                )}
              </div>
            </section>

            {/* Gateway 鏡像的歷史紀錄 */}
            <section className="card overflow-hidden" aria-labelledby="exit-history">
              <div className="card-header">
                <h2 id="exit-history" className="card-title">
                  {t("Exit 紀錄")}</h2>
                <span className="text-xs text-text-muted">{t("由 Gateway 的 Indexer 鏡像")}</span>
              </div>
              {history.view.state === 'ready' && history.view.data.length === 0 && (
                <p className="px-5 py-6 text-sm text-text-muted">{t("還沒有 Exit 紀錄。")}</p>
              )}
              {history.view.state === 'ready' && history.view.data.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">{t("編號")}</th>
                        <th scope="col">{t("申報")}</th>
                        <th scope="col">{t("領回")}</th>
                        <th scope="col">{t("可領取時間")}</th>
                        <th scope="col">{t("狀態")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.view.data.map((row) => (
                        <tr key={row.exitId} className="cursor-default">
                          <td className="font-mono text-xs">#{row.exitId}</td>
                          <td>
                            <Usdc value={row.amount} />
                          </td>
                          <td>{row.payout === null ? <span className="text-text-muted">—</span> : <Usdc value={row.payout} />}</td>
                          <td className="text-xs">{formatDateTime(dateFromUnixSeconds(row.claimableAt)) ?? '—'}</td>
                          <td>
                            <StatusBadge tone={row.status === 'ACTIVE' ? 'warning' : 'neutral'}>
                              {row.status === 'ACTIVE' ? t("進行中") : row.status === 'FINALIZED' ? t("已領取") : row.status === 'CANCELLED' ? t("已取消") : t("未知")}
                            </StatusBadge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="px-5 empty:hidden">
                <QueryFootnote view={history.view} retry={history.retry} />
              </div>
            </section>
          </div>

          <aside className="space-y-4">
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}
