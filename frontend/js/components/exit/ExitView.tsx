'use client'

/**
 * 鏈上退出（Exit，規格 v3 §3「Exit 與結算」）：Gateway 不配合或不可用時，使用者不經 Gateway 取回資金。
 *
 *   發起 requestExit(amount)：amount 不得超過 Vault 中當下的可用餘額
 *   等待 Exit 視窗 = MAX_MACAROON_TTL + challengePeriod（> 4 小時）：發起前簽發的憑證都能在這段時間內結算完畢
 *   finalizeExit()：支付 min(amount, 可用餘額 − 未釋放的挑戰上限)，不需要 Gateway 的簽名（FIX_PLAN C-1／C-2 的新版）。
 *   被挑戰的圈存在鏈上結算、或過了結算期限後可以釋放；領取時以 finalizeExitWithRelease(可釋放的 id) 先釋放再領取，
 *   一筆交易完成（每批最多 MAX_RELEASE_ITEMS 筆，超過時先以 releaseChallenges 分批釋放）。
 *   舊版部署（沒有 getOutstandingChallenged）沿用 finalizeExit 與舊公式 min(claimable, 可用餘額 − 已挑戰總額)。
 *
 * 狀態直接讀鏈（ExitManager.getExit），不依賴 Gateway；Gateway 的鏡像紀錄只作為歷史清單。
 * 建置時有釘選部署位址（NEXT_PUBLIC_DEPLOYMENT）時，Gateway 停機或回報與釘選不符的資料、重新整理頁面後仍可查看、發起、領取與取消 Exit：
 * 合約位址改用釘選值、狀態以公開 RPC 讀取（FIX_PLAN FP-2）。進度條只用這次 Exit 自己的發起與可領取時間（F-8）。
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
import { envText } from '@/lang/app'
import { featureAccess } from '@/libs/environment'
import { FlowError, isMissingContractFunction, readClient, verifyDeployment } from '@/libs/onchain'
import { exitClaimPlan, exitPhase, exitProgress, isChallengeReleasable, type ExitChallengeItem, type ExitClaimPlan, type ExitPhase } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'
import type { PublicClient } from 'viem'

type Address = `0x${string}`

/** 一次讀取的挑戰項目上限（也是合約每批釋放的上限） */
const MAX_ITEMS = 500
const READ_CONCURRENCY = 10

interface ChainExit {
  exitId: bigint
  amount: bigint
  claimable: bigint
  requestedAt: number
  claimableAt: number
  status: number
  window: number
  available: bigint
  /** 讀取當下的鏈上時間與本機時間的差（秒）：倒數與「是否已過結算期限」都以鏈上時間判斷 */
  chainOffsetSec: number
  /** 新版 ExitManager（C-1／C-2）；舊部署沒有 getOutstandingChallenged 時為 false */
  v2: boolean
  /** v2：未釋放的挑戰上限；舊版：已挑戰總額 */
  outstanding: bigint
  items: ExitChallengeItem[]
  /** 挑戰項目超過一次讀取的上限 */
  itemsTruncated: boolean
  maxReleaseItems: number
}

/** 直接讀鏈：Exit、可用餘額、鏈上時間，以及（新版）每個挑戰項目的上限、結算期限與是否已結算。 */
async function readExitState(reader: PublicClient, exitManager: Address, vault: Address, account: Address): Promise<ChainExit> {
  const localNow = Math.floor(Date.now() / 1000)
  const [exit, window, available, block] = await Promise.all([
    reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getExit', args: [account] }),
    reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getExitWindow' }),
    reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'getAvailableBalance', args: [account] }),
    reader.getBlock(),
  ])
  const base = {
    exitId: exit.exitId,
    amount: exit.amount,
    claimable: exit.claimable,
    requestedAt: Number(exit.requestedAt),
    claimableAt: Number(exit.claimableAt),
    status: Number(exit.status),
    window: Number(window),
    available,
    chainOffsetSec: Number(block.timestamp) - localNow,
  }
  if (exit.exitId === BigInt(0)) return { ...base, v2: true, outstanding: BigInt(0), items: [], itemsTruncated: false, maxReleaseItems: MAX_ITEMS }
  let outstanding: bigint
  try {
    outstanding = await reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getOutstandingChallenged', args: [exit.exitId] })
  } catch (error) {
    if (!isMissingContractFunction(error)) throw error
    // 舊版部署：沿用已挑戰總額與 finalizeExit
    const total = await reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengedTotal', args: [exit.exitId] })
    return { ...base, v2: false, outstanding: total, items: [], itemsTruncated: false, maxReleaseItems: MAX_ITEMS }
  }
  const [ids, max] = await Promise.all([
    reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengedIds', args: [exit.exitId] }),
    reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'MAX_RELEASE_ITEMS' }).catch(() => BigInt(MAX_ITEMS)),
  ])
  const slice = ids.slice(0, MAX_ITEMS)
  const items: ExitChallengeItem[] = new Array(slice.length)
  let next = 0
  const worker = async () => {
    while (next < slice.length) {
      const i = next++
      const id = slice[i]
      const [info, settled] = await Promise.all([
        reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exit.exitId, id] }),
        reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id] }),
      ])
      items[i] = { macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, slice.length) }, worker))
  const maxReleaseItems = Math.min(MAX_ITEMS, Math.max(1, Number(max)))
  return { ...base, v2: true, outstanding, items, itemsTruncated: ids.length > slice.length, maxReleaseItems }
}

function planOf(ex: ChainExit, chainNowSec: number): ExitClaimPlan | null {
  if (!ex.v2) return null
  return exitClaimPlan({ amount: ex.amount, available: ex.available, outstanding: ex.outstanding, items: ex.items, chainNowSec, maxItems: ex.maxReleaseItems })
}

/** 舊版公式：min(claimable, 可用餘額 − 已挑戰總額) */
function legacyPayout(ex: ChainExit): bigint {
  const free = ex.available > ex.outstanding ? ex.available - ex.outstanding : BigInt(0)
  return ex.claimable < free ? ex.claimable : free
}

type Action = 'request' | 'finalize' | 'cancel'

const ACTION_STEPS: Record<Action, { key: string; label: string }[]> = {
  request: [
    { key: 'check', label: '核對合約與餘額' },
    { key: 'send', label: '送出 Exit 交易' },
    { key: 'sync', label: 'Gateway 同步' },
  ],
  finalize: [
    { key: 'check', label: '確認可領取' },
    { key: 'send', label: '送出領取交易' },
    { key: 'sync', label: 'Gateway 同步' },
  ],
  cancel: [
    { key: 'check', label: '核對 Exit' },
    { key: 'send', label: '送出取消交易' },
    { key: 'sync', label: 'Gateway 同步' },
  ],
}

const phaseInfo: Record<ExitPhase, { label: string; tone: 'neutral' | 'warning' | 'success' | 'info' }> = {
  none: { label: '沒有進行中的 Exit', tone: 'neutral' },
  waiting: { label: '挑戰期中', tone: 'warning' },
  claimable: { label: '可以領取', tone: 'success' },
  finalized: { label: '已領取', tone: 'neutral' },
  cancelled: { label: '已取消', tone: 'neutral' },
  unknown: { label: '狀態未知', tone: 'neutral' },
}

function formatDuration(sec: number): string {
  if (sec <= 0) return '0 分'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return [d ? `${d} 天` : '', h ? `${h} 小時` : '', !d && m ? `${m} 分` : ''].filter(Boolean).join(' ') || '不到 1 分'
}

/** 被挑戰、尚未釋放的圈存：已上鏈結算或過了結算期限的，領取時一併釋放；其餘保留到結算期限。 */
function ChallengeList({ ex, plan, chainNow }: { ex: ChainExit; plan: ExitClaimPlan | null; chainNow: number }) {
  const active = ex.items.filter((item) => item.cap > BigInt(0))
  return (
    <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
      <p>
        被挑戰、尚未釋放的上限共 <span className="font-medium tabular-nums">{formatUsdc(ex.outstanding.toString())} USDC</span>
        {plan && plan.releasable.length > 0 && (
          <>
            ；其中 {plan.releasable.length} 筆（{formatUsdc(plan.releasableAmount.toString())} USDC）已可釋放，領取時會一併釋放
          </>
        )}
        。仍可能結算的部分保留在 Vault，之後可再出金或 Exit。
      </p>
      {active.length > 0 && (
        <ul className="max-h-48 space-y-1 overflow-y-auto">
          {active.map((item) => {
            const releasable = isChallengeReleasable(item, chainNow)
            return (
              <li key={item.macaroonId} className="flex flex-wrap items-center justify-between gap-x-3">
                <span className="font-mono" title={item.macaroonId}>
                  {item.macaroonId.slice(0, 10)}…{item.macaroonId.slice(-6)}
                </span>
                <span className="tabular-nums">{formatUsdc(item.cap.toString())} USDC</span>
                <span className={releasable ? 'text-emerald-700' : ''}>
                  {item.settled
                    ? '已上鏈結算，可釋放'
                    : releasable
                      ? '已過結算期限，可釋放'
                      : `仍可能結算，保留到 ${formatDateTime(dateFromUnixSeconds(item.settleDeadline)) ?? '—'}`}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {ex.itemsTruncated && <p>挑戰項目超過 {MAX_ITEMS} 筆，只列出並釋放前 {MAX_ITEMS} 筆；其餘可在下次領取前再釋放。</p>}
    </div>
  )
}

export default function ExitView() {
  const c = useConsole()
  const queryClient = useQueryClient()
  const gate = useActionGate(c.env, c.account, 'exit')
  const getSession = useWalletSession()
  const [action, setAction] = useState<Action>('request')
  const flow = useTxFlow(ACTION_STEPS[action])
  const [amountText, setAmountText] = useState('')

  // ready 時來自 /meta；Gateway 停機且有釘選時來自釘選值
  const exitManager = c.deployment?.contracts.exitManager ?? null
  const vault = c.deployment?.contracts.vault ?? null
  const chainId = c.deployment?.chainId ?? null

  const chainExit = useChainRead<ChainExit>(
    c.chainScope && c.address && exitManager ? queryKeys.chainAccount(c.chainScope, c.address, 'exit') : null,
    () => readExitState(readClient(chainId as number), exitManager as Address, vault as Address, c.address as Address)
  )
  const history = useUserExits(c.scope, c.address)

  const ex = chainExit.view.state === 'ready' ? chainExit.view.data : null
  // 以鏈上時間判斷（讀取時記下鏈上與本機的時差）
  const chainNow = c.nowSec + (ex?.chainOffsetSec ?? 0)
  const phase: ExitPhase = ex ? exitPhase(ex.status, ex.claimableAt, chainNow) : 'unknown'
  const active = phase === 'waiting' || phase === 'claimable'
  const amount = parseUsdcInput(amountText)
  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return '請輸入大於 0 的金額，小數最多 6 位。'
    if (ex && amount > ex.available) return '超過 Vault 中目前的可用餘額。'
    return null
  }, [amountText, amount, ex])

  const plan = ex ? planOf(ex, chainNow) : null
  const expectedPayout = ex ? (plan ? plan.payout : legacyPayout(ex)) : null

  const refresh = () => {
    if (!c.address) return
    if (c.chainScope) void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.chainScope, c.address, 'exit') })
    if (!c.scope) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.userExits(c.scope, c.address) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.userBalance(c.scope, c.address) })
  }

  const execute = (which: Action) => {
    setAction(which)
    void flow.run(async (ctx) => {
          const access = featureAccess(c.env, 'exit')
          if (!access.ok) throw new FlowError(access.message)
          const deployment = access.deployment
          const em = deployment.contracts.exitManager as Address | null
          if (!em) throw new FlowError('此部署沒有回報 ExitManager 位址。')
          const session = await getSession(deployment.chainId)
          const checked = await ctx.step('check', async () => {
            await verifyDeployment(session.publicClient, deployment.chainId, deployment.contracts, { exitManager: true })
            // 以送交易的那個節點重新讀一次（含挑戰項目），時間以鏈上區塊時間為準
            const state = await readExitState(session.publicClient, em, deployment.contracts.vault as Address, session.account)
            const nowOnChain = Math.floor(Date.now() / 1000) + state.chainOffsetSec
            const p = exitPhase(state.status, state.claimableAt, nowOnChain)
            if (which === 'request' && (p === 'waiting' || p === 'claimable')) throw new FlowError('已經有進行中的 Exit。')
            if (which === 'finalize' && p !== 'claimable') throw new FlowError('尚未到可領取時間，或沒有進行中的 Exit。')
            if (which === 'cancel' && p !== 'waiting' && p !== 'claimable') throw new FlowError('沒有進行中的 Exit。')
            const claimPlan = planOf(state, nowOnChain)
            if (which === 'finalize') {
              const payout = claimPlan ? claimPlan.payout : legacyPayout(state)
              if (payout <= BigInt(0)) throw new FlowError('目前沒有可領取的金額：被挑戰、仍可能結算的圈存上限占用了全部可用餘額。等它們結算或過期後再領取。')
              if (claimPlan) {
                ctx.detail(
                  'check',
                  claimPlan.releasable.length > 0
                    ? `釋放 ${claimPlan.releasable.length} 筆已結算或已過期的挑戰，預計領回 ${formatUsdc(claimPlan.payout.toString())} USDC`
                    : `預計領回 ${formatUsdc(claimPlan.payout.toString())} USDC`
                )
              }
            }
            if (which === 'request') {
              if (amount === null || amount <= BigInt(0)) throw new FlowError('請輸入金額。')
              const avail = await session.publicClient.readContract({
                address: deployment.contracts.vault as Address,
                abi: VAULT_ABI,
                functionName: 'getAvailableBalance',
                args: [session.account],
              })
              if (amount > avail) throw new FlowError(`超過 Vault 中目前的可用餘額（${formatUsdc(avail.toString())} USDC）。`)
            }
            return claimPlan
          })
          const block = await ctx.step('send', async () => {
            const common = { account: session.account, chain: session.chain, address: em, abi: withErrors(EXIT_MANAGER_ABI) } as const
            const chunks = which === 'finalize' && checked ? checked.chunks : []
            // 可釋放的項目超過一批時，先以 releaseChallenges 分批釋放，最後一批與領取同一筆交易
            for (let i = 0; i < chunks.length - 1; i++) {
              ctx.detail('send', `釋放第 ${i + 1}／${chunks.length - 1} 批挑戰（${chunks[i].length} 筆）…`)
              const releaseHash = await session.walletClient.writeContract({
                ...common,
                functionName: 'releaseChallenges',
                args: [session.account, chunks[i] as Address[]],
              })
              ctx.tx('send', releaseHash)
              await waitForSuccess(session.publicClient, releaseHash)
            }
            const last = chunks[chunks.length - 1]
            const hash =
              which === 'request'
                ? await session.walletClient.writeContract({ ...common, functionName: 'requestExit', args: [amount as bigint] })
                : which === 'finalize'
                  ? last
                    ? await session.walletClient.writeContract({ ...common, functionName: 'finalizeExitWithRelease', args: [last as Address[]] })
                    : await session.walletClient.writeContract({ ...common, functionName: 'finalizeExit' })
                  : await session.walletClient.writeContract({ ...common, functionName: 'cancelExit' })
            ctx.tx('send', hash)
            ctx.detail('send', '交易已送出，等待區塊確認…')
            const { blockNumber } = await waitForSuccess(session.publicClient, hash)
            ctx.detail('send', `已在區塊 ${blockNumber.toString()} 確認`)
            return blockNumber
          })
          refresh()
          if (deployment.offline) {
            ctx.skip('sync', 'Gateway 無法使用，略過同步（不影響 Exit 本身；Gateway 恢復後會自動補上紀錄）')
            if (which === 'request') setAmountText('')
            return
          }
          ctx.mark('sync', 'active')
          const synced = await waitForIndexer(block)
          ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : '交易已在鏈上生效；Gateway 尚未同步（Gateway 失聯時不影響 Exit 本身）。')
          refresh()
          if (which === 'request') setAmountText('')
        }, ACTION_STEPS[which])
  }

  const remaining = ex && phase === 'waiting' ? ex.claimableAt - chainNow : 0
  // 只用這次 Exit 自己的時間：挑戰期在 Exit 進行中被調整時，已發起的 Exit 不受影響（F-8）
  const progress = ex && phase === 'waiting' ? exitProgress(ex.requestedAt, ex.claimableAt, chainNow) : phase === 'claimable' ? 100 : 0

  return (
    <>
      <PageHeader
        title="鏈上退出（Exit）"
        description="不經 Gateway，直接向合約領回餘額。"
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
                  目前狀態
                </h2>
                {ex && <StatusBadge tone={phaseInfo[phase].tone}>{phaseInfo[phase].label}</StatusBadge>}
              </div>
              <div className="card-body space-y-5">
                {!exitManager && c.deployment && <p className="text-sm text-text-muted">此部署沒有回報 ExitManager 位址，無法使用 Exit。</p>}
                {c.offline && (
                  <p className="text-xs text-text-muted">{envText.fallbackLabel(c.deployment?.fallback ?? null)}：狀態以公開 RPC 直接讀鏈，合約位址使用建置時的釘選值。</p>
                )}
                {chainExit.view.state === 'loading' && <div className="skeleton h-20 w-full" />}
                {chainExit.view.state === 'idle' && !c.waiting && (c.address ? <p className="text-sm text-text-muted">{c.idleMessage}</p> : gate.notice)}
                <QueryFootnote view={chainExit.view} retry={chainExit.retry} />

                {ex && (
                  <>
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                      <div>
                        <p className="label">Vault 可用餘額（鏈上）</p>
                        <p className="mt-0.5 font-semibold tabular-nums text-ink">{formatUsdc(ex.available.toString())} USDC</p>
                      </div>
                      <div>
                        <p className="label">{active ? '這次 Exit 的視窗' : 'Exit 視窗'}</p>
                        <p className="mt-0.5 tabular-nums text-ink">{formatDuration(active ? ex.claimableAt - ex.requestedAt : ex.window)}</p>
                      </div>
                      {active && (
                        <div>
                          <p className="label">申報金額</p>
                          <p className="mt-0.5 tabular-nums text-ink">{formatUsdc(ex.amount.toString())} USDC</p>
                        </div>
                      )}
                    </div>

                    {active && (
                      <div className="space-y-2">
                        <div className="flex items-baseline justify-between text-xs text-text-muted">
                          <span>發起於 {formatDateTime(dateFromUnixSeconds(ex.requestedAt)) ?? '—'}</span>
                          <span>可領取 {formatDateTime(dateFromUnixSeconds(ex.claimableAt)) ?? '—'}</span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="progressbar" aria-valuenow={Math.round(progress)} aria-valuemin={0} aria-valuemax={100}>
                          <div className={`h-full rounded-full ${phase === 'claimable' ? 'bg-emerald-600' : 'bg-ink'}`} style={{ width: `${progress}%` }} />
                        </div>
                        <p className="flex items-center gap-2 text-sm text-ink">
                          {phase === 'waiting' ? (
                            <>
                              <Hourglass size={15} aria-hidden /> 還需 {formatDuration(remaining)}
                              <span className="text-xs text-text-muted">（{relativeTime(ex.claimableAt, chainNow) ?? ''}）</span>
                            </>
                          ) : (
                            <>
                              <CircleCheck size={15} className="text-emerald-600" aria-hidden /> 已可領取，預計領回{' '}
                              <span className="font-semibold tabular-nums">{formatUsdc((expectedPayout ?? BigInt(0)).toString())} USDC</span>
                            </>
                          )}
                        </p>
                        {phase === 'waiting' && expectedPayout !== null && (
                          <p className="text-xs text-text-secondary">
                            以目前的鏈上狀態估算，到期時可領回約 <span className="tabular-nums">{formatUsdc(expectedPayout.toString())} USDC</span>（實際以領取當下的合約計算為準）。
                          </p>
                        )}
                        {!ex.v2 && ex.outstanding > BigInt(0) && (
                          <p className="text-xs text-amber-800">
                            有 {formatUsdc(ex.outstanding.toString())} USDC 被挑戰（仍可能被結算的圈存），領取時會保留在 Vault，之後可再出金或 Exit。
                            此部署的 ExitManager 是舊版，被挑戰的金額不會在結算後釋放。
                          </p>
                        )}
                        {ex.v2 && ex.outstanding > BigInt(0) && <ChallengeList ex={ex} plan={plan} chainNow={chainNow} />}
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
                          領取
                        </button>
                        <button type="button" className="btn-secondary" onClick={() => execute('cancel')} disabled={!gate.ok || flow.busy}>
                          <X size={16} aria-hidden />
                          取消 Exit
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-4 border-t border-line pt-5">
                        <AmountField
                          id="exit-amount"
                          label="退出金額"
                          value={amountText}
                          onChange={setAmountText}
                          max={ex.available}
                          error={amountError}
                          hint="進行中暫停簽發新憑證與出金"
                          disabled={flow.busy}
                        />
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => execute('request')}
                          disabled={!gate.ok || flow.busy || amount === null || amountError !== null}
                        >
                          <LogOut size={16} aria-hidden />
                          發起 Exit
                        </button>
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
                  Exit 紀錄
                </h2>
                <span className="text-xs text-text-muted">由 Gateway 的 Indexer 鏡像</span>
              </div>
              {c.offline && <p className="px-5 py-6 text-sm text-text-muted">Gateway 無法使用，不顯示歷史紀錄；上方的目前狀態直接讀自鏈上。</p>}
              {history.view.state === 'ready' && history.view.data.length === 0 && (
                <p className="px-5 py-6 text-sm text-text-muted">還沒有 Exit 紀錄。</p>
              )}
              {history.view.state === 'ready' && history.view.data.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">編號</th>
                        <th scope="col">申報</th>
                        <th scope="col">領回</th>
                        <th scope="col">可領取時間</th>
                        <th scope="col">狀態</th>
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
                              {row.status === 'ACTIVE' ? '進行中' : row.status === 'FINALIZED' ? '已領取' : row.status === 'CANCELLED' ? '已取消' : '未知'}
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
              <p className="mb-3 text-sm font-medium text-ink">進度</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}
