'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 單張憑證的明細（放在右側抽屜）：規格 §3 的時間線、金額、上鏈結算、爭議入口與結算證據下載。
 * 上鏈與爭議資訊來自 GET /settlements/{id}（公開讀取）；證據下載需要使用者或供應商本人簽名（AuthQuery）。
 */
import { useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, Download, Scale } from 'lucide-react'
import CredentialAgentSection from '@/js/components/credentials/CredentialAgentSection'
import { Field, PHASE_TEXT, when, type CredentialRole } from '@/js/components/credentials/shared'
import { AddressText, CopyButton, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import { fetchMacaroonEvidence } from '@/libs/api/funds'
import type { Ticket } from '@/libs/api/types'
import { credentialPhase, onChainStatusInfo, ticketStatusInfo, type TimeWindowParams } from '@/libs/credentials'
import type { EnvironmentState } from '@/libs/environment'
import { dateFromIso, dateFromUnixSeconds, formatDateTime, formatUsdc } from '@/libs/format'
import { saveJsonFile, useAuthQuery } from '@/libs/hooks/useAuthQuery'
import type { CredentialAgent } from '@/libs/hooks/useCredentialAgent'
import { useSettlement } from '@/libs/hooks/useGatewayQueries'
import { flowErrorMessage } from '@/libs/onchain'
import { isDisputeOpen } from '@/libs/protocol'

const STAMP_TONE: Record<string, string> = {
  success: 'border-emerald-700 bg-emerald-50 text-emerald-800',
  warning: 'border-amber-700 bg-amber-50 text-amber-800',
  danger: 'border-red-700 bg-red-50 text-red-700',
  info: 'border-sky-700 bg-sky-50 text-sky-800',
  brand: 'border-ember bg-brand-soft text-ember-deep',
  neutral: 'border-text-muted bg-surface-muted text-text-secondary',
}

interface Milestone {
  label: string
  at: number | null
}

function milestones(ticket: Ticket, params: TimeWindowParams): Milestone[] {
  const created = dateFromIso(ticket.createdAt)
  const e = ticket.expiresAt
  return [
    { label: t("簽發"), at: created ? Math.floor(created.getTime() / 1000) : null },
    { label: t("到期"), at: e },
    {
      label: t("回報截止"),
      at: e !== null && params.reportGrace !== null ? e + params.reportGrace : null
    },
    {
      label: t("階段一結束"),
      at: e !== null && params.settlementGrace !== null ? e + params.settlementGrace : null
    },
    { label: t("結算期限"), at: ticket.settleDeadline },
  ]
}

export default function CredentialDetail({
  ticket,
  role,
  nowSec,
  params,
  explorer,
  env,
  canSign,
  agent = null,
}: {
  ticket: Ticket
  role: CredentialRole
  nowSec: number
  params: TimeWindowParams
  explorer: string | null
  env: EnvironmentState
  /** 目前連線的錢包就是這張憑證的當事人（不是唯讀檢視） */
  canSign: boolean
  /** 代理服務有啟用時才有值（沒有設定 NEXT_PUBLIC_AGENT_SERVICE_URL 就是 null，不顯示付款請求區塊） */
  agent?: CredentialAgent | null
}) {
  const scope = env.status === 'ready' ? env.scope : null
  const status = ticketStatusInfo(ticket.status)
  const onChain = onChainStatusInfo(ticket)
  const phase = credentialPhase(ticket, params, nowSec)
  const counterparty = role === 'user' ? ticket.providerAddress : ticket.userAddress
  const settled = ticket.status === 'SETTLED' && ticket.onChainStatus === 'POSTED'
  const settlement = useSettlement(settled && !ticket.legacy ? scope : null, ticket.macaroonId)
  const sv = settlement.view.state === 'ready' ? settlement.view.data : null

  const signQuery = useAuthQuery(env)
  const [evidenceState, setEvidenceState] = useState<{ busy: boolean; error: string | null; done: boolean }>({ busy: false, error: null, done: false })

  const downloadEvidence = async () => {
    setEvidenceState({ busy: true, error: null, done: false })
    try {
      const auth = await signQuery(ticket.macaroonId)
      const body = await fetchMacaroonEvidence(ticket.macaroonId, auth)
      saveJsonFile(`settle402-evidence-${ticket.macaroonId}.json`, body)
      setEvidenceState({ busy: false, error: null, done: true })
    } catch (error) {
      setEvidenceState({ busy: false, error: flowErrorMessage(error), done: false })
    }
  }

  const dp = sv?.disputeParams ?? null
  const disputeOpenable = Boolean(
    role === 'user' && canSign && dp !== null && sv?.dispute === null && nowSec <= dp.windowEndsAt && sv?.onChain?.settled
  )

  return (
    <div className="space-y-6">
      {/* 票券：上限、實際用量與狀態章 */}
      <div className="ticket-notch frame-dash grid grid-cols-[minmax(0,1fr)_92px] rounded-[16px] bg-surface-subtle">
        <div className="flex min-w-0 flex-col gap-1.5 px-5 py-4">
          <span className="truncate font-mono text-[11px] text-text-muted">NO. {(ticket.macaroonIdHash ?? ticket.macaroonId).slice(0, 10)}</span>
          <span className="truncate text-[13px] text-text-secondary">
            {role === 'user' ? t("付給") : t("來自")} <span className="font-mono">{counterparty.slice(0, 6)}…{counterparty.slice(-4)}</span>
          </span>
          <span className="font-mono text-[28px] font-bold leading-none text-ink">
            {ticket.actualAmount === null ? '—' : formatUsdc(ticket.actualAmount)}
            <span className="ml-1 text-[13px] font-normal text-text-muted">/ {formatUsdc(ticket.maxCapAmount) ?? '—'} USDC</span>
          </span>
        </div>
        <div className="flex items-center justify-center border-l-2 border-dotted border-ink/50">
          <span className={`stamp-once rounded-md border-2 px-1.5 py-1 font-pixel text-[11px] ${STAMP_TONE[status.tone]}`}>{ticket.status}</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={status.tone} title={status.hint}>
          {status.label}
        </StatusBadge>
        <StatusBadge tone={onChain.tone} title={onChain.hint}>
          {onChain.label}
        </StatusBadge>
        {ticket.legacy && <span className="badge-neutral">{t("舊部署")}</span>}
      </div>

      {/* 時間線（規格 §3） */}
      <section aria-label={t("時間線")}>
        <h3 className="eyebrow mb-2">{t("時間線")}</h3>
        {phase.key !== 'unknown' && (
          <p className="mb-3 rounded-[10px] bg-brand-soft px-3 py-2 text-xs text-text-secondary">
            <span className="font-medium text-ink">{t("目前：")}</span>
            {PHASE_TEXT[phase.key]}
            {'until' in phase && t("（{0}）", when(phase.until, nowSec))}
          </p>
        )}
        <ol className="space-y-0">
          {milestones(ticket, params).map((m, index, all) => {
            const passed = m.at !== null && m.at <= nowSec
            return (
              <li key={m.label} className="relative flex gap-3 pb-3 last:pb-0">
                {index < all.length - 1 && (
                  <span className={`absolute left-[6px] top-5 h-[calc(100%-0.75rem)] border-l-2 ${passed ? 'border-ink' : 'border-dashed border-line-strong'}`} aria-hidden />
                )}
                <span className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-[3px] ${passed ? 'bg-brand' : 'bg-surface-muted'}`} aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                    <span className={passed ? 'font-medium text-ink' : 'text-text-secondary'}>{m.label}</span>
                    <span className="text-xs tabular-nums text-text-muted" title={formatDateTime(dateFromUnixSeconds(m.at)) ?? undefined}>
                      {m.at === null ? '—' : when(m.at, nowSec)}
                    </span>
                  </p>
                </div>
              </li>
            )
          })}
        </ol>
      </section>

      <section aria-label={t("金額")}>
        <h3 className="eyebrow mb-2">{t("金額")}</h3>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3">
          <Field label={role === 'user' ? t("供應商") : t("付款人")}>
            <AddressText address={counterparty} />
          </Field>
          <Field label={t("上限")}>
            <Usdc value={ticket.maxCapAmount} />
          </Field>
          <Field label={t("實際用量")}>
            {ticket.actualAmount === null ? <span className="text-text-muted">{t("尚未回報")}</span> : <Usdc value={ticket.actualAmount} />}
          </Field>
          <Field label={t("退回額度")}>
            {ticket.refundedAmount === null ? <span className="text-text-muted">—</span> : <Usdc value={ticket.refundedAmount} />}
          </Field>
          <Field label={t("手續費")}>
            <Usdc value={ticket.feeAmount} />
          </Field>
          <Field label={t("上鏈交易")}>
            <TxHashLink hash={ticket.onChainTxHash} explorer={explorer} />
          </Field>
        </dl>
      </section>

      {ticket.conflict && (
        <p className="flex items-start gap-2 rounded-[10px] bg-red-50 px-3 py-2 text-xs text-red-800">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            {t("鏈上結算金額與 Gateway 接受的用量不同：供應商對同一張憑證簽了兩個金額。兩份簽名可作為罰沒證據。")}{' '}
            <Link href={`/disputes?slash=${encodeURIComponent(ticket.macaroonId)}`} className="font-semibold underline underline-offset-2">
              {t("舉證雙簽")}
            </Link>
          </span>
        </p>
      )}
      {ticket.lastRejectReason && <p className="text-xs text-amber-800">{t("最近一次上鏈被拒絕：")}{ticket.lastRejectReason}</p>}

      {/* 上鏈結算與爭議 */}
      {settled && !ticket.legacy && (
        <section aria-label={t("鏈上結算與爭議")}>
          <h3 className="eyebrow mb-2">{t("鏈上結算與爭議")}</h3>
          {settlement.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          {settlement.view.state === 'error' && <p className="text-xs text-red-700">{t("無法取得結算狀態：")}{settlement.view.error.message}</p>}
          {sv && (
            <div className="space-y-3 rounded-[12px] bg-surface-subtle p-3 text-sm">
              {sv.onChain === null && <p className="text-text-muted">{t("鏈上狀態暫時無法取得（RPC 不可用）。")}</p>}
              {sv.onChain?.settled && (
                <p className="text-text-secondary">
                  {tn(
                    "鏈上紀錄：{0}，上鏈於 {1}",
                    <span className="font-medium tabular-nums text-ink">{formatUsdc(sv.onChain.amount)} USDC</span>,
                    formatDateTime(dateFromUnixSeconds(sv.onChain.postedAt)) ?? '—'
                  )}
                </p>
              )}
              {sv.dispute && (
                <p className="flex flex-wrap items-center gap-2">
                  <Scale size={14} className="text-text-muted" aria-hidden />
                  {t("已有爭議")}<StatusBadge tone={isDisputeOpen(sv.dispute.status) ? 'warning' : 'neutral'}>{sv.dispute.status}</StatusBadge>
                  <Link className="link text-xs" href={`/disputes?id=${sv.dispute.id}`}>
                    {t("查看爭議")}</Link>
                </p>
              )}
              {dp && !sv.dispute && (
                <p className="text-xs text-text-muted">
                  {nowSec <= dp.windowEndsAt ? t("爭議窗口：{0}截止", when(dp.windowEndsAt, nowSec)) : t("爭議窗口已結束")}{' '}
                  {t("· 全額爭議保證金 {0} USDC", formatUsdc(dp.bondForFullAmount))}
                </p>
              )}
              {disputeOpenable && (
                <Link href={`/disputes?open=${ticket.macaroonId}`} className="btn-secondary btn-sm">
                  <Scale size={14} aria-hidden />
                  {t("對這筆結算提出爭議")}</Link>
              )}
            </div>
          )}
        </section>
      )}

      {/* 結算證據 */}
      {!ticket.legacy && (
        <section aria-label={t("結算證據")}>
          <h3 className="eyebrow mb-2">{t("結算證據")}</h3>
          {role === 'provider' && <p className="mb-3 text-xs text-text-secondary">{t("Gateway 失聯時可憑此自行結算，請先下載保存。")}</p>}
          <button type="button" className="btn-secondary btn-sm" onClick={downloadEvidence} disabled={!canSign || evidenceState.busy}>
            <Download size={14} aria-hidden />
            {evidenceState.busy ? t("等待錢包簽名…") : t("簽名並下載證據（JSON）")}
          </button>
          {!canSign && <p className="mt-2 text-xs text-text-muted">{t("需要以當事人的錢包連線。")}</p>}
          {evidenceState.done && <p className="mt-2 text-xs text-emerald-700">{t("已下載。")}</p>}
          {evidenceState.error && <p className="mt-2 text-xs text-red-700">{evidenceState.error}</p>}
        </section>
      )}

      {/* Claude 代理的付款請求：只有付款人自己（使用者方向、錢包就是當事人）才有 */}
      {agent && role === 'user' && canSign && !ticket.legacy && <CredentialAgentSection macaroonId={ticket.macaroonId} agent={agent} />}

      <section aria-label={t("識別碼")} className="border-t-2 border-dashed border-line pt-4">
        <dl className="grid grid-cols-1 gap-3">
          <Field label={t("憑證 ID")}>
            <span className="inline-flex max-w-full items-center gap-1">
              <span className="address truncate" title={ticket.macaroonId}>
                {ticket.macaroonId}
              </span>
              <CopyButton value={ticket.macaroonId} label={t("複製憑證 ID")} />
            </span>
          </Field>
          {ticket.macaroonIdHash && (
            <Field label={t("鏈上 macaroonId（bytes32）")}>
              <span className="inline-flex max-w-full items-center gap-1">
                <span className="address truncate" title={ticket.macaroonIdHash}>
                  {ticket.macaroonIdHash.slice(0, 18)}…{ticket.macaroonIdHash.slice(-6)}
                </span>
                <CopyButton value={ticket.macaroonIdHash} label={t("複製 macaroonId")} />
              </span>
            </Field>
          )}
        </dl>
      </section>
    </div>
  )
}
