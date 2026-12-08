'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 支付爭議。
 *
 * - 左側清單：「我提出的」（此地址是付款的使用者）或「針對我的」（此地址是供應商）。
 * - 右側明細：金額、保證金、證據期與仲裁期、雙方提交的證據雜湊、結案結果與賠付來源。
 * - 開啟爭議：只能對已上鏈結算、72 小時內、尚無爭議的憑證；保證金 max(0.1 USDC, 爭議金額 × 10%) 由錢包支付（需先授權 Vault）。
 * - 協議看不到服務的實際內容：證據只以雜湊上鏈，原文由當事人自行保存並在仲裁時出示。
 * - Gateway 停機或與釘選的部署不符（有釘選部署位址）時，清單與明細拿不到或不可採信；改以爭議編號（或憑證的 bytes32 編號）直接讀鏈，
 *   仍可提交證據、觸發 autoResolve 或 resolveByTimeout（合約位址用釘選值，）。
 */
import { useEffect, useMemo, useState } from 'react'
import type { PublicClient } from 'viem'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import { FileText, Gavel, Scale } from 'lucide-react'
import { isNotFound } from '@/libs/api/errors'
import AccountBar from '@/js/components/account/AccountBar'
import { Field, when } from '@/js/components/credentials/shared'
import PageHeader from '@/js/components/PageHeader'
import EquivocationCard from '@/js/components/disputes/EquivocationCard'
import EnvironmentNotice, { ContractSourceNote } from '@/js/components/status/EnvironmentNotice'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText, EmptyState, Pagination, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import type { Dispute } from '@/libs/api/funds'
import { DISPUTE_ABI, ERC20_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import type { Tone } from '@/libs/credentials'
import { dateFromIso, dateFromUnixSeconds, formatDateTime, formatUsdc, parseAmount, shortAddress } from '@/libs/format'
import { useConsole } from '@/libs/hooks/useConsole'
import { envText } from '@/lang/app'
import { featureAccess } from '@/libs/environment'
import { useDispute, useDisputes, useSettlement } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { CHAIN_DISPUTE_STATUSES, DISPUTE_REASONS, disputeActionProblem, disputableAmount, disputeBond, disputeTimeline, evidenceHashOf, isDisputeOpen, type DisputeAction } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`
type Side = 'user' | 'provider'

const STATUS: Record<string, { label: string; tone: Tone }> = lazy(() => ({
  OPENED: { label: t("已開啟"), tone: 'warning' },
  EVIDENCE_PERIOD: { label: t("證據期"), tone: 'warning' },
  ARBITRATION: { label: t("仲裁中"), tone: 'warning' },
  RESOLVED: { label: t("已裁決退款"), tone: 'success' },
  REJECTED: { label: t("已駁回"), tone: 'neutral' },
  AUTO_RESOLVED: { label: t("供應商未回應，全額退款"), tone: 'success' },
  TIMED_OUT: { label: t("仲裁逾時，不退款"), tone: 'neutral' },
}))

const RESOLUTION: Record<string, string> = lazy(() => ({
  FULL_REFUND: t("全額退款"),
  PARTIAL_REFUND: t("部分退款"),
  NO_REFUND: t("不退款（保證金歸供應商）"),
  REFUND_AND_SLASH: t("退款並罰沒質押"),
}))

function statusInfo(status: string) {
  return STATUS[status] ?? { label: t("未知"), tone: 'neutral' as Tone }
}

function reasonLabel(reason: string): string {
  return DISPUTE_REASONS.find((r) => r.key === reason)?.label ?? t("未知理由")
}

const OPEN_STEPS = lazy(() => ([
  { key: 'check', label: t("核對結算與合約") },
  { key: 'approve', label: t("授權保證金") },
  { key: 'send', label: t("送出爭議") },
  { key: 'sync', label: t("Gateway 同步") },
]))
const EVIDENCE_STEPS = lazy(() => ([
  { key: 'check', label: t("核對爭議") },
  { key: 'send', label: t("送出證據") },
  { key: 'sync', label: t("Gateway 同步") },
]))
const CLOSE_STEPS = lazy(() => ([
  { key: 'check', label: t("核對條件") },
  { key: 'send', label: t("送出結案") },
  { key: 'sync', label: t("Gateway 同步") },
]))

// ── 開啟爭議 ────────────────────────────────────────────────────────────────

function OpenDisputeForm({ macaroonId, onDone }: { macaroonId: string; onDone: () => void }) {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(OPEN_STEPS)
  const settlement = useSettlement(c.scope, macaroonId)
  const sv = settlement.view.state === 'ready' ? settlement.view.data : null
  const dp = sv?.disputeParams ?? null

  const [reason, setReason] = useState<number>(0)
  const [amountText, setAmountText] = useState('')
  const [evidence, setEvidence] = useState('')

  const max = parseAmount(dp?.maxDisputableAmount)
  const amount = parseUsdcInput(amountText)
  const bond = amount !== null && amount > BigInt(0) ? disputeBond(amount) : null
  const hash = evidenceHashOf(evidence)
  const windowOpen = dp !== null && c.nowSec <= dp.windowEndsAt
  const isPayer = sv?.onChain?.settled === true && c.address !== null && sv.onChain.user.toLowerCase() === c.address.toLowerCase()

  const amountError = useMemo(() => {
    if (amountText.trim() === '') return null
    if (amount === null || amount <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (max !== null && amount > max) return t("超過這筆結算可爭議的上限。")
    return null
  }, [amountText, amount, max])

  const blocked: string | null = !sv
    ? null
    : sv.dispute
      ? t("這張憑證已經有爭議，每張憑證只能開一次。")
      : !sv.onChain
        ? t("鏈上狀態暫時無法取得，請稍後再試。")
        : !sv.onChain.settled || !dp
          ? t("這張憑證尚未在鏈上結算，不能提出爭議。")
          : !windowOpen
            ? t("已超過 72 小時的爭議窗口（自結算上鏈起算）。")
            : c.address === null
              ? t("請連接這筆結算的付款人錢包後再提出爭議。")
              : !isPayer
              ? t("只有付款的使用者可以對這筆結算提出爭議。")
              : null

  const submit = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !sv || !dp || !sv.onChain?.settled) throw new FlowError(t("結算資訊尚未就緒。"))
      if (amount === null || amountError) throw new FlowError(amountError ?? t("請輸入爭議金額。"))
      if (!hash) throw new FlowError(t("請填寫爭議說明（只會以雜湊上鏈）。"))
      const meta = c.env.meta
      const session = await getSession(meta.chainId)
      const { usdc } = await ctx.step('check', async () => {
        const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { dispute: true })
        if (dp.contract.toLowerCase() !== (meta.deployment.contracts.dispute ?? '').toLowerCase()) {
          throw new FlowError(t("結算資訊中的爭議合約與目前的部署不同，已停止。"))
        }
        if (sv.onChain && sv.onChain.settled && sv.onChain.user.toLowerCase() !== session.account.toLowerCase()) {
          throw new FlowError(t("目前的錢包不是這筆結算的付款人。"))
        }
        const [[hasDispute], compensated] = await Promise.all([
          session.publicClient.readContract({
            address: dp.contract as Address,
            abi: DISPUTE_ABI,
            functionName: 'getMacaroonDispute',
            args: [dp.macaroonId as Address],
          }),
          session.publicClient.readContract({ address: dp.contract as Address, abi: DISPUTE_ABI, functionName: 'getCompensated', args: [dp.macaroonId as Address] }),
        ])
        if (hasDispute) throw new FlowError(t("鏈上已經有這張憑證的爭議。"))
        // 上限以鏈上的已補償額重算（Gateway 的回應可能早於這次補償）：雙簽補償後合約只接受剩下的金額
        const onChainMax = sv.onChain && sv.onChain.settled ? disputableAmount(BigInt(sv.onChain.amount), compensated) : BigInt(0)
        if (amount > onChainMax) throw new FlowError(t("超過這筆結算目前可爭議的上限 {0} USDC（已扣除雙簽補償）。", formatUsdc(onChainMax.toString())))
        const balance = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
        if (balance < disputeBond(amount)) throw new FlowError(t("錢包中的 USDC 不足以支付保證金（需要 {0} USDC）。", formatUsdc(disputeBond(amount).toString())))
        return checked
      })
      const vault = meta.deployment.contracts.vault as Address
      const need = disputeBond(amount)
      await ctx.step('approve', async () => {
        const allowance = await session.publicClient.readContract({ address: usdc, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, vault] })
        if (allowance >= need) {
          ctx.detail('approve', t("已有足夠的授權，略過"))
          return
        }
        const approveHash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: usdc,
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [vault, need],
        })
        ctx.tx('approve', approveHash)
        await waitForSuccess(session.publicClient, approveHash)
        ctx.detail('approve', t("授權 {0} USDC（恰好是保證金）", formatUsdc(need.toString())))
      })
      const block = await ctx.step('send', async () => {
        const txHash = await session.walletClient.writeContract({
          account: session.account,
          chain: session.chain,
          address: dp.contract as Address,
          abi: withErrors(DISPUTE_ABI),
          functionName: 'openDispute',
          args: [dp.macaroonId as Address, reason, amount, hash],
        })
        ctx.tx('send', txHash)
        const { blockNumber } = await waitForSuccess(session.publicClient, txHash)
        return blockNumber
      })
      ctx.mark('sync', 'active')
      const synced = await waitForIndexer(block)
      ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步；稍後會出現在清單中。"))
      if (c.scope && c.address) void queryClient.invalidateQueries({ queryKey: queryKeys.settlement(c.scope, macaroonId) })
      onDone()
    })

  return (
    <section className="card" aria-labelledby="open-dispute">
      <div className="card-header">
        <h2 id="open-dispute" className="card-title">
          {t("對一筆結算提出爭議")}</h2>
        <Link href="/disputes" className="btn-ghost btn-sm">
          {t("取消")}</Link>
      </div>
      <div className="card-body grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="space-y-5">
          {settlement.view.state === 'loading' && <div className="skeleton h-24 w-full" />}
          <QueryFootnote view={settlement.view} retry={settlement.retry} />
          {sv && (
            <dl className="grid grid-cols-2 gap-4 rounded-[12px] bg-surface-subtle px-4 py-3">
              <Field label={t("供應商")}>
                <AddressText address={sv.ticket.providerAddress} />
              </Field>
              <Field label={t("已結算金額")}>{sv.onChain?.settled ? <Usdc value={sv.onChain.amount} /> : '—'}</Field>
              <Field label={t("可爭議上限")}>{dp ? <Usdc value={dp.maxDisputableAmount} /> : '—'}</Field>
              <Field label={t("爭議窗口")}>{dp ? (windowOpen ? t("{0}截止", when(dp.windowEndsAt, c.nowSec)) : t("已結束")) : '—'}</Field>
            </dl>
          )}
          {blocked && <p className="rounded-[12px] bg-amber-50 px-3 py-2 text-sm text-amber-900">{blocked}</p>}

          {sv && !blocked && (
            <>
              <fieldset className="space-y-2">
                <legend className="label mb-1.5">{t("理由")}</legend>
                {DISPUTE_REASONS.map((r) => (
                  <label key={r.value} className={`flex cursor-pointer gap-3 rounded-[12px] px-3 py-2.5 transition-colors ${reason === r.value ? 'bg-brand-soft' : 'bg-surface-subtle hover:bg-surface-muted'}`}>
                    <input type="radio" name="reason" className="mt-1" checked={reason === r.value} onChange={() => setReason(r.value)} disabled={flow.busy} />
                    <span className="text-sm">
                      <span className="font-medium text-ink">{r.label}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <AmountField
                id="dispute-amount"
                label={t("爭議金額")}
                value={amountText}
                onChange={setAmountText}
                max={max}
                error={amountError}
                hint={bond !== null ? t("保證金 {0} USDC", formatUsdc(bond.toString())) : t("保證金：max(0.1 USDC, 金額 × 10%)")}
                disabled={flow.busy}
              />
              <div className="space-y-1.5">
                <label htmlFor="dispute-evidence" className="label">
                  {t("說明與證據（只以雜湊上鏈）")}</label>
                <textarea
                  id="dispute-evidence"
                  className="input min-h-[7rem]"
                  value={evidence}
                  onChange={(event) => setEvidence(event.target.value)}
                  placeholder={t("例如：用量回報與我方紀錄不符，我方紀錄顯示……")}
                  disabled={flow.busy}
                />
                <p className="break-all text-xs text-text-muted">
                  {hash ? t("證據雜湊 {0}", hash) : t("只上鏈雜湊，請自行保存原文")}
                </p>
              </div>
              {gate.notice}
              <button
                type="button"
                className="btn-primary"
                onClick={submit}
                disabled={!gate.ok || flow.busy || amount === null || amountError !== null || !hash}
              >
                <Scale size={16} aria-hidden />
                {flow.busy ? t("處理中…") : t("支付保證金並開啟爭議")}
              </button>
            </>
          )}
        </div>
        <div className="space-y-4">
          <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
        </div>
      </div>
    </section>
  )
}

// ── 爭議明細 ────────────────────────────────────────────────────────────────

/**
 * 送出前以鏈上狀態核對：按鈕依 Gateway 的鏡像顯示，Indexer 落後時可能與鏈上不同。
 * 讀 getDispute 與最新區塊的時間，條件不符時不開錢包、直接說明原因；符合時再模擬一次，把其他會被拒的情況也擋在送出前。
 */
async function checkDisputeOnChain(args: {
  client: PublicClient
  dispute: Address
  disputeId: Address
  action: DisputeAction
  account: Address
  evidenceHash: Address | null
}): Promise<string | null> {
  const [info, block] = await Promise.all([
    args.client.readContract({ address: args.dispute, abi: DISPUTE_ABI, functionName: 'getDispute', args: [args.disputeId] }),
    args.client.getBlock(),
  ])
  const problem = disputeActionProblem(
    args.action,
    {
      exists: info.openedAt !== BigInt(0),
      status: Number(info.status),
      evidenceDeadline: Number(info.evidenceDeadline),
      providerResponded: info.providerEvidenceHash !== ZERO_BYTES32,
      user: info.user,
      provider: info.provider,
    },
    Number(block.timestamp),
    args.account
  )
  if (problem) return problem
  const common = { account: args.account, address: args.dispute, abi: withErrors(DISPUTE_ABI) } as const
  if (args.action === 'evidence') await args.client.simulateContract({ ...common, functionName: 'submitEvidence', args: [args.disputeId, args.evidenceHash as Address] })
  else if (args.action === 'auto') await args.client.simulateContract({ ...common, functionName: 'autoResolve', args: [args.disputeId] })
  else await args.client.simulateContract({ ...common, functionName: 'resolveByTimeout', args: [args.disputeId] })
  return null
}

function DisputeDetailPanel({ id, side }: { id: string; side: Side }) {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const detail = useDispute(c.scope, id)
  const d = detail.view.state === 'ready' ? detail.view.data : null
  const flow = useTxFlow(EVIDENCE_STEPS)
  const [evidence, setEvidence] = useState('')
  const hash = evidenceHashOf(evidence)

  const timeline = disputeTimeline(d?.evidenceDeadline ?? null)
  const providerResponded = d ? d.evidences.some((e) => e.submitterRole === 'PROVIDER') : false
  const open = d ? isDisputeOpen(d.status) : false
  const isProvider = d !== null && c.canSign && c.address !== null && d.providerAddress.toLowerCase() === c.address.toLowerCase()
  const canSubmitEvidence = open && isProvider && timeline.evidenceDeadline !== null && c.nowSec <= timeline.evidenceDeadline
  const canAutoResolve = open && !providerResponded && timeline.canAutoResolveAfter !== null && c.nowSec > timeline.canAutoResolveAfter
  const canTimeout = open && providerResponded && timeline.canTimeoutAfter !== null && c.nowSec > timeline.canTimeoutAfter

  const send = (kind: 'evidence' | 'auto' | 'timeout') =>
    flow.run(
      async (ctx) => {
        const access = featureAccess(c.env, 'dispute')
        if (!access.ok) throw new FlowError(access.message)
        if (!d) throw new FlowError(t("爭議資料尚未就緒。"))
        if (!d.onChainDisputeId) throw new FlowError(t("這筆爭議沒有鏈上編號，無法操作。"))
        const deployment = access.deployment
        const disputeAddress = deployment.contracts.dispute as Address | null
        if (!disputeAddress) throw new FlowError(t("此部署沒有回報爭議合約位址。"))
        const session = await getSession(deployment.chainId)
        await ctx.step('check', async () => {
          await verifyDeployment(session.publicClient, deployment.chainId, deployment.contracts, { dispute: true })
          if (kind === 'evidence' && !hash) throw new FlowError(t("請填寫證據內容。"))
          const problem = await checkDisputeOnChain({
            client: session.publicClient,
            dispute: disputeAddress,
            disputeId: d.onChainDisputeId as Address,
            action: kind,
            account: session.account,
            evidenceHash: hash as Address | null,
          })
          if (problem) {
            // 畫面依的是落後的鏡像：重新整理，讓按鈕跟上鏈上狀態
            if (c.scope) void queryClient.invalidateQueries({ queryKey: queryKeys.dispute(c.scope, id) })
            throw new FlowError(problem)
          }
        })
        const block = await ctx.step('send', async () => {
          const common = { account: session.account, chain: session.chain, address: disputeAddress, abi: withErrors(DISPUTE_ABI) } as const
          const disputeId = d.onChainDisputeId as Address
          const txHash =
            kind === 'evidence'
              ? await session.walletClient.writeContract({ ...common, functionName: 'submitEvidence', args: [disputeId, hash as Address] })
              : kind === 'auto'
                ? await session.walletClient.writeContract({ ...common, functionName: 'autoResolve', args: [disputeId] })
                : await session.walletClient.writeContract({ ...common, functionName: 'resolveByTimeout', args: [disputeId] })
          ctx.tx('send', txHash)
          const { blockNumber } = await waitForSuccess(session.publicClient, txHash)
          return blockNumber
        })
        ctx.mark('sync', 'active')
        const synced = await waitForIndexer(block)
        ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步。"))
        if (c.scope) void queryClient.invalidateQueries({ queryKey: queryKeys.dispute(c.scope, id) })
        setEvidence('')
      },
      kind === 'evidence' ? EVIDENCE_STEPS : CLOSE_STEPS
    )

  if (detail.view.state === 'loading') return <div className="card card-body"><div className="skeleton h-48 w-full" /></div>
  // Gateway 找不到爭議時回的是憑證的錯誤碼（40401），訊息要說爭議
  if (detail.view.state === 'error' && isNotFound(detail.view.error))
    return (
      <div className="card">
        <EmptyState icon={<Scale size={18} />} title={t("找不到這筆爭議")} />
      </div>
    )
  if (!d)
    return (
      <div className="card card-body">
        <QueryFootnote view={detail.view} retry={detail.retry} />
      </div>
    )

  const info = statusInfo(d.status)
  const counterparty = side === 'user' ? d.providerAddress : d.userAddress
  return (
    <section className="card" aria-label={t("爭議明細")}>
      <div className="card-header flex-wrap">
        <div className="min-w-0">
          <h2 className="card-title">{reasonLabel(d.reason)}</h2>
          <p className="mt-0.5 text-xs text-text-muted">
            {side === 'user' ? t("對供應商") : t("來自使用者")} {shortAddress(counterparty)}  {t("· 開啟於")} {formatDateTime(dateFromIso(d.createdAt)) ?? '—'}
          </p>
        </div>
        <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
      </div>
      <div className="card-body space-y-6">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-3">
          <Field label={t("爭議金額")}>
            <Usdc value={d.disputedAmount} />
          </Field>
          <Field label={t("保證金")}>
            <Usdc value={d.bondAmount} />
          </Field>
          <Field label={t("裁決")}>{d.resolution ? RESOLUTION[d.resolution] ?? t("未知") : <span className="text-text-muted">{t("尚未結案")}</span>}</Field>
          <Field label={t("退款")}>{d.refundAmount === null ? '—' : <Usdc value={d.refundAmount} />}</Field>
          <Field label={t("由供應商餘額支付")}>{d.paidFromBalance === null ? '—' : <Usdc value={d.paidFromBalance} />}</Field>
          <Field label={t("由質押補足")}>{d.paidFromStake === null ? '—' : <Usdc value={d.paidFromStake} />}</Field>
          {d.unpaid !== null && parseAmount(d.unpaid) !== BigInt(0) && (
            <Field label={t("未能支付")}>
              <span className="text-red-700">
                <Usdc value={d.unpaid} />
              </span>
            </Field>
          )}
          <Field label={t("開啟交易")}>
            <TxHashLink hash={d.openedTxHash} explorer={c.explorer} />
          </Field>
          <Field label={t("結案交易")}>
            <TxHashLink hash={d.closedTxHash} explorer={c.explorer} />
          </Field>
        </dl>

        <div>
          <h3 className="eyebrow mb-2">{t("期限")}</h3>
          <ol className="space-y-2 text-sm">
            <li className="flex justify-between gap-3">
              <span className="text-text-secondary">{t("證據期截止（供應商回應期限）")}</span>
              <span className="tabular-nums text-ink">{timeline.evidenceDeadline ? when(timeline.evidenceDeadline, c.nowSec) : '—'}</span>
            </li>
            <li className="flex justify-between gap-3">
              <span className="text-text-secondary">{t("仲裁期限（證據期後 7 天）")}</span>
              <span className="tabular-nums text-ink">{timeline.canTimeoutAfter ? when(timeline.canTimeoutAfter, c.nowSec) : '—'}</span>
            </li>
            {d.resolvedAt && (
              <li className="flex justify-between gap-3">
                <span className="text-text-secondary">{t("結案時間")}</span>
                <span className="tabular-nums text-ink">{formatDateTime(dateFromUnixSeconds(d.resolvedAt))}</span>
              </li>
            )}
          </ol>
        </div>

        <div>
          <h3 className="eyebrow mb-2">{t("證據（只有雜湊）")}</h3>
          {d.evidences.length === 0 ? (
            <p className="text-sm text-text-muted">{t("尚無提交的證據。")}</p>
          ) : (
            <ul className="space-y-2">
              {d.evidences.map((e) => (
                <li key={`${e.evidenceHash}-${e.createdAt}`} className="flex items-start gap-2 text-xs">
                  <FileText size={14} className="mt-0.5 shrink-0 text-text-muted" aria-hidden />
                  <span className="min-w-0">
                    <span className="font-medium text-ink">{e.submitterRole === 'PROVIDER' ? t("供應商") : e.submitterRole === 'USER' ? t("使用者") : t("其他")}</span>
                    <span className="ml-2 text-text-muted">{formatDateTime(dateFromIso(e.createdAt)) ?? ''}</span>
                    <span className="block break-all font-mono text-text-secondary">{e.evidenceHash}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {open && (
          <div className="space-y-4 border-t-2 border-dashed border-line pt-5">
            {canSubmitEvidence && (
              <div className="space-y-2">
                <label htmlFor="provider-evidence" className="label">
                  {t("提交回應證據（供應商）")}</label>
                <textarea
                  id="provider-evidence"
                  className="input min-h-[6rem]"
                  value={evidence}
                  onChange={(event) => setEvidence(event.target.value)}
                  placeholder={t("例如：使用者簽署的用量回報與服務紀錄摘要……")}
                  disabled={flow.busy}
                />
                <p className="break-all text-xs text-text-muted">{hash ? t("證據雜湊 {0}", hash) : t("只上鏈雜湊，請自行保存原文")}</p>
                <button type="button" className="btn-primary btn-sm" onClick={() => send('evidence')} disabled={!gate.ok || flow.busy || !hash}>
                  {t("送出證據")}</button>
              </div>
            )}
            {(canAutoResolve || canTimeout) && (
              <div className="space-y-2">
                <p className="text-sm text-text-secondary">
                  {canAutoResolve
                    ? t("證據期已過且供應商沒有回應：任何人都可以觸發全額退款（保證金退還）。")
                    : t("仲裁期限已過仍未裁決：任何人都可以觸發逾時結案（不退款、保證金退還）。")}
                </p>
                <button type="button" className="btn-secondary btn-sm" onClick={() => send(canAutoResolve ? 'auto' : 'timeout')} disabled={!gate.ok || flow.busy}>
                  <Gavel size={14} aria-hidden />
                  {canAutoResolve ? t("觸發全額退款") : t("觸發逾時結案")}
                </button>
              </div>
            )}
            {!canSubmitEvidence && !canAutoResolve && !canTimeout && (
              <p className="text-xs text-text-muted">
                {providerResponded ? t("供應商已提交證據，等待仲裁者裁決。") : t("證據期中，等待供應商回應。")}
              </p>
            )}
            {(canSubmitEvidence || canAutoResolve || canTimeout) && gate.notice}
            {flow.status !== 'idle' && <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />}
          </div>
        )}
      </div>
    </section>
  )
}

// ── Gateway 無法使用時：直接讀鏈的爭議操作 ────────────────────────────────────────

const ZERO_BYTES32 = `0x${'0'.repeat(64)}`
const BYTES32_INPUT_RE = /^0x[0-9a-fA-F]{64}$/

interface ChainDispute {
  disputeId: Address
  user: string
  provider: string
  status: string
  disputedAmount: bigint
  bond: bigint
  evidenceDeadline: number
  resolvedAt: number
  providerResponded: boolean
}

function OfflineDisputePanel() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account, 'dispute')
  const getSession = useWalletSession()
  const flow = useTxFlow(EVIDENCE_STEPS)
  const [idText, setIdText] = useState('')
  const [loading, setLoading] = useState(false)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [d, setD] = useState<ChainDispute | null>(null)
  const [evidence, setEvidence] = useState('')
  const hash = evidenceHashOf(evidence)
  const disputeAddress = (c.deployment?.contracts.dispute ?? null) as Address | null

  const lookup = async (id: string) => {
    if (!c.deployment || !disputeAddress) return
    if (!BYTES32_INPUT_RE.test(id)) {
      setLookupError(t("請輸入 0x 開頭、64 個十六進位字元的爭議編號或憑證編號。"))
      return
    }
    setLoading(true)
    setLookupError(null)
    try {
      const reader = readClient(c.deployment.chainId)
      let info = await reader.readContract({ address: disputeAddress, abi: DISPUTE_ABI, functionName: 'getDispute', args: [id as Address] })
      if (info.disputeId === ZERO_BYTES32) {
        // 不是爭議編號：當成憑證的 bytes32 編號再查一次
        const [has, disputeId] = await reader.readContract({ address: disputeAddress, abi: DISPUTE_ABI, functionName: 'getMacaroonDispute', args: [id as Address] })
        if (!has) {
          setD(null)
          setLookupError(t("鏈上沒有這筆爭議。"))
          return
        }
        info = await reader.readContract({ address: disputeAddress, abi: DISPUTE_ABI, functionName: 'getDispute', args: [disputeId] })
      }
      setD({
        disputeId: info.disputeId,
        user: info.user,
        provider: info.provider,
        status: CHAIN_DISPUTE_STATUSES[Number(info.status)] ?? 'UNKNOWN',
        disputedAmount: info.disputedAmount,
        bond: info.bond,
        evidenceDeadline: Number(info.evidenceDeadline),
        resolvedAt: Number(info.resolvedAt),
        providerResponded: info.providerEvidenceHash !== ZERO_BYTES32,
      })
    } catch {
      setLookupError(t("無法在鏈上讀取爭議（RPC 暫時無法連線）。"))
    } finally {
      setLoading(false)
    }
  }

  const timeline = disputeTimeline(d ? d.evidenceDeadline : null)
  const open = d ? isDisputeOpen(d.status) : false
  const isProvider = d !== null && c.canSign && c.address !== null && d.provider.toLowerCase() === c.address.toLowerCase()
  const canSubmitEvidence = open && isProvider && timeline.evidenceDeadline !== null && c.nowSec <= timeline.evidenceDeadline
  const canAutoResolve = open && d !== null && !d.providerResponded && timeline.canAutoResolveAfter !== null && c.nowSec > timeline.canAutoResolveAfter
  const canTimeout = open && d !== null && d.providerResponded && timeline.canTimeoutAfter !== null && c.nowSec > timeline.canTimeoutAfter

  const send = (kind: 'evidence' | 'auto' | 'timeout') =>
    flow.run(
      async (ctx) => {
        const access = featureAccess(c.env, 'dispute')
        if (!access.ok) throw new FlowError(access.message)
        if (!d) throw new FlowError(t("請先查詢爭議。"))
        const deployment = access.deployment
        const target = deployment.contracts.dispute as Address | null
        if (!target) throw new FlowError(t("此部署沒有爭議合約位址。"))
        const session = await getSession(deployment.chainId)
        await ctx.step('check', async () => {
          await verifyDeployment(session.publicClient, deployment.chainId, deployment.contracts, { dispute: true })
          if (kind === 'evidence' && !hash) throw new FlowError(t("請填寫證據內容。"))
          // 查詢之後鏈上可能已改變（別人先結案、供應商剛回應）：送出前再讀一次
          const problem = await checkDisputeOnChain({
            client: session.publicClient,
            dispute: target,
            disputeId: d.disputeId,
            action: kind,
            account: session.account,
            evidenceHash: hash as Address | null,
          })
          if (problem) {
            void lookup(d.disputeId)
            throw new FlowError(problem)
          }
        })
        await ctx.step('send', async () => {
          const common = { account: session.account, chain: session.chain, address: target, abi: withErrors(DISPUTE_ABI) } as const
          const txHash =
            kind === 'evidence'
              ? await session.walletClient.writeContract({ ...common, functionName: 'submitEvidence', args: [d.disputeId, hash as Address] })
              : kind === 'auto'
                ? await session.walletClient.writeContract({ ...common, functionName: 'autoResolve', args: [d.disputeId] })
                : await session.walletClient.writeContract({ ...common, functionName: 'resolveByTimeout', args: [d.disputeId] })
          ctx.tx('send', txHash)
          await waitForSuccess(session.publicClient, txHash)
        })
        ctx.skip('sync', t("Gateway 無法使用，略過同步；Gateway 恢復後會依鏈上事件更新"))
        setEvidence('')
        await lookup(d.disputeId)
      },
      kind === 'evidence' ? EVIDENCE_STEPS : CLOSE_STEPS
    )

  return (
    <section className="card" aria-labelledby="offline-dispute">
      <div className="card-header">
        <h2 id="offline-dispute" className="card-title">
          {t("以鏈上編號查詢爭議")}</h2>
        <span className="text-xs text-text-muted">{envText.fallbackLabel(c.deployment?.fallback ?? null)}  {t("· 直接讀鏈")}</span>
      </div>
      <div className="card-body space-y-4">
        <p className="text-xs text-text-muted">
          {t("Gateway 無法使用時不列出爭議。輸入爭議編號（開啟爭議的交易紀錄裡有）或憑證的鏈上編號，直接向爭議合約查詢。")}</p>
        <div className="flex flex-wrap gap-2">
          <input
            className="input min-w-0 flex-1 font-mono text-xs"
            placeholder={t("0x…（64 個十六進位字元）")}
            value={idText}
            onChange={(event) => setIdText(event.target.value.trim())}
            spellCheck={false}
            aria-label={t("爭議或憑證編號")}
          />
          <button type="button" className="btn-secondary" onClick={() => void lookup(idText)} disabled={loading || !disputeAddress}>
            {loading ? t("查詢中…") : t("查詢")}
          </button>
        </div>
        {lookupError && <p className="text-sm text-red-700">{lookupError}</p>}
        {d && (
          <>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-3">
              <Field label={t("狀態")}>
                <StatusBadge tone={statusInfo(d.status).tone}>{statusInfo(d.status).label}</StatusBadge>
              </Field>
              <Field label={t("爭議金額")}>
                <Usdc value={d.disputedAmount.toString()} />
              </Field>
              <Field label={t("保證金")}>
                <Usdc value={d.bond.toString()} />
              </Field>
              <Field label={t("使用者")}>
                <AddressText address={d.user} />
              </Field>
              <Field label={t("供應商")}>
                <AddressText address={d.provider} />
              </Field>
              <Field label={t("證據期截止")}>{timeline.evidenceDeadline ? when(timeline.evidenceDeadline, c.nowSec) : '—'}</Field>
            </dl>
            {open && (
              <div className="space-y-3 border-t-2 border-dashed border-line pt-4">
                {canSubmitEvidence && (
                  <div className="space-y-2">
                    <textarea
                      className="input min-h-[5rem]"
                      value={evidence}
                      onChange={(event) => setEvidence(event.target.value)}
                      placeholder={t("供應商的回應證據（只以雜湊上鏈，請自行保存原文）")}
                      disabled={flow.busy}
                      aria-label={t("回應證據")}
                    />
                    <button type="button" className="btn-primary btn-sm" onClick={() => send('evidence')} disabled={!gate.ok || flow.busy || !hash}>
                      {t("送出證據")}</button>
                  </div>
                )}
                {(canAutoResolve || canTimeout) && (
                  <button type="button" className="btn-secondary btn-sm" onClick={() => send(canAutoResolve ? 'auto' : 'timeout')} disabled={!gate.ok || flow.busy}>
                    <Gavel size={14} aria-hidden />
                    {canAutoResolve ? t("觸發全額退款") : t("觸發逾時結案")}
                  </button>
                )}
                {!canSubmitEvidence && !canAutoResolve && !canTimeout && (
                  <p className="text-xs text-text-muted">{d.providerResponded ? t("供應商已提交證據，等待仲裁者裁決。") : t("證據期中，等待供應商回應。")}</p>
                )}
                {(canSubmitEvidence || canAutoResolve || canTimeout) && gate.notice}
                {flow.status !== 'idle' && <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

// ── 頁面 ────────────────────────────────────────────────────────────────────

const PAGE_SIZE = 20

export default function DisputesView() {
  const c = useConsole()
  const params = useSearchParams()
  const openId = params?.get('open')?.trim() || null
  const slashId = params?.get('slash')?.trim() || null
  const [side, setSide] = useState<Side>('user')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<string | null>(params?.get('id')?.trim() || null)

  useEffect(() => setPage(1), [c.address, side])
  const list = useDisputes(c.scope, c.address, side, page, PAGE_SIZE)
  const data = list.view.state === 'ready' ? list.view.data : null

  // 沒有選取時，預設選第一筆
  useEffect(() => {
    if (!selected && data && data.data.length > 0) setSelected(data.data[0].id)
  }, [data, selected])


  return (
    <>
      <PageHeader
        title={t("支付爭議")}
        help="/docs/guide#dispute"
        description={t("對已上鏈結算的憑證提出付款爭議、補交證據、查看結果。結算上鏈後 72 小時內可提出。")}
        actions={
          <Link href="/credentials" className="btn-secondary">
            {t("從支付憑證提出爭議")}</Link>
        }
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        {c.offline && <OfflineDisputePanel />}
        {openId && !c.offline && <OpenDisputeForm key={openId} macaroonId={openId} onDone={() => undefined} />}
        {slashId && <EquivocationCard key={slashId} macaroonId={slashId} />}

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]">
          <section className="card overflow-hidden" aria-label={t("爭議清單")}>
            <div className="card-header">
              <div className="segmented" role="group" aria-label={t("爭議方向")}>
                <button type="button" aria-pressed={side === 'user'} onClick={() => { setSide('user'); setSelected(null) }}>
                  {t("我提出的")}</button>
                <button type="button" aria-pressed={side === 'provider'} onClick={() => { setSide('provider'); setSelected(null) }}>
                  {t("針對我的")}</button>
              </div>
            </div>
            {list.view.state === 'loading' && <div className="space-y-3 p-5"><div className="skeleton h-10" /><div className="skeleton h-10" /></div>}
            {list.view.state === 'idle' && !c.waiting && <EmptyState icon={<Scale size={18} />} title={c.idleMessage} />}
            <div className="px-5 empty:hidden">
              <QueryFootnote view={list.view} retry={list.retry} />
            </div>
            {data && data.data.length === 0 && (
              <EmptyState icon={<Scale size={18} />} title={t("沒有爭議")} />
            )}
            {data && data.data.length > 0 && (
              <ul className="divide-y-2 divide-dashed divide-line" role="listbox" aria-label={t("爭議")}>
                {data.data.map((d: Dispute) => {
                  const info = statusInfo(d.status)
                  const active = selected === d.id
                  const other = side === 'user' ? d.providerAddress : d.userAddress
                  return (
                    <li key={d.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => setSelected(d.id)}
                        className={`flex w-full items-start gap-3 px-5 py-3 text-left transition-colors ${active ? 'bg-surface-muted' : 'hover:bg-surface-subtle'}`}
                      >
                        <AddressAvatar address={other} size={22} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-[0.8125rem] text-ink">{shortAddress(other)}</span>
                            <span className="shrink-0 text-sm font-medium tabular-nums text-ink">{formatUsdc(d.disputedAmount)}</span>
                          </span>
                          <span className="mt-1 flex items-center justify-between gap-2">
                            <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
                            <span className="text-2xs text-text-muted">{reasonLabel(d.reason)}</span>
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {data && (
              <Pagination page={data.pagination.page} totalPages={data.pagination.totalPages} totalItems={data.pagination.totalItems} onChange={setPage} />
            )}
          </section>

          <div className="min-w-0">
            {selected ? (
              <DisputeDetailPanel key={selected} id={selected} side={side} />
            ) : (
              <section className="card" aria-labelledby="dispute-howto">
                <div className="card-header">
                  <h2 id="dispute-howto" className="card-title">
                    {t("怎麼提出爭議")}
                  </h2>
                </div>
                <div className="card-body space-y-3 text-sm text-text-secondary">
                  <ol className="list-decimal space-y-1.5 pl-5">
                    <li>{t("在「支付憑證」選一筆已上鏈結算的憑證。")}</li>
                    <li>{t("結算上鏈後 72 小時內，在憑證明細按「對這筆結算提出爭議」。")}</li>
                    <li>{t("用錢包支付保證金：爭議金額的 10%，最少 0.1 USDC。")}</li>
                    <li>{t("供應商在證據期內回應。沒有回應時，任何人都可以觸發全額退款，保證金退還。")}</li>
                    <li>{t("進入仲裁後，若仲裁期限（證據期後 7 天）到了仍未裁決，爭議逾時結案：不退款，保證金退還。")}</li>
                  </ol>
                  <p className="text-xs text-text-muted">{t("選一筆爭議可以看明細。協議看不到服務的實際內容，證據只以雜湊上鏈，原文請自行保存。")}</p>
                </div>
              </section>
            )}
          </div>
        </div>
        <ContractSourceNote result={c.envResult} />
      </div>
    </>
  )
}
