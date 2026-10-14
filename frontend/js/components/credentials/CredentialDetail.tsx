'use client'

/**
 * 單張憑證的明細（放在右側抽屜）：規格 §3 的時間線、金額、上鏈結算、爭議入口與結算證據下載。
 * 上鏈與爭議資訊來自 GET /settlements/{id}（公開讀取）；證據下載需要使用者或供應商本人簽名（AuthQuery）。
 */
import { useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, Download, Scale } from 'lucide-react'
import { Field, PHASE_TEXT, when, type CredentialRole } from '@/js/components/credentials/shared'
import { AddressText, CopyButton, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import { fetchMacaroonEvidence } from '@/libs/api/funds'
import type { Ticket } from '@/libs/api/types'
import { credentialPhase, onChainStatusInfo, ticketStatusInfo, type TimeWindowParams } from '@/libs/credentials'
import type { EnvironmentState } from '@/libs/environment'
import { dateFromIso, dateFromUnixSeconds, formatDateTime, formatUsdc } from '@/libs/format'
import { saveJsonFile, useAuthQuery } from '@/libs/hooks/useAuthQuery'
import { useSettlement } from '@/libs/hooks/useGatewayQueries'
import { flowErrorMessage } from '@/libs/onchain'
import { isDisputeOpen } from '@/libs/protocol'

interface Milestone {
  label: string
  at: number | null
  note: string
}

function milestones(ticket: Ticket, params: TimeWindowParams): Milestone[] {
  const created = dateFromIso(ticket.createdAt)
  const e = ticket.expiresAt
  return [
    { label: '簽發', at: created ? Math.floor(created.getTime() / 1000) : null, note: '使用者簽名、Gateway 附署並圈存上限金額' },
    { label: '到期', at: e, note: '之後不能再用這張憑證呼叫服務' },
    {
      label: '回報截止',
      at: e !== null && params.reportGrace !== null ? e + params.reportGrace : null,
      note: '供應商最晚在此前向 Gateway 回報用量',
    },
    {
      label: '階段一結束',
      at: e !== null && params.settlementGrace !== null ? e + params.settlementGrace : null,
      note: '此前上鏈結算需附 Gateway 結算附署；之後供應商可自行送鏈',
    },
    { label: '結算期限', at: ticket.settleDeadline, note: '之後不能再結算，未結算的圈存全額釋放' },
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
}: {
  ticket: Ticket
  role: CredentialRole
  nowSec: number
  params: TimeWindowParams
  explorer: string | null
  env: EnvironmentState
  /** 目前連線的錢包就是這張憑證的當事人（不是唯讀檢視） */
  canSign: boolean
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
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={status.tone} title={status.hint}>
          {status.label}
        </StatusBadge>
        <StatusBadge tone={onChain.tone} title={onChain.hint}>
          {onChain.label}
        </StatusBadge>
        {ticket.legacy && <span className="badge-neutral">舊部署</span>}
      </div>

      {/* 時間線（規格 §3） */}
      <section aria-label="時間線">
        <h3 className="eyebrow mb-2">時間線</h3>
        {phase.key !== 'unknown' && (
          <p className="mb-3 rounded-lg bg-surface-subtle px-3 py-2 text-xs text-text-secondary">
            <span className="font-medium text-ink">目前：</span>
            {PHASE_TEXT[phase.key]}
            {'until' in phase && `（${when(phase.until, nowSec)}）`}
          </p>
        )}
        <ol className="space-y-0">
          {milestones(ticket, params).map((m, index, all) => {
            const passed = m.at !== null && m.at <= nowSec
            return (
              <li key={m.label} className="relative flex gap-3 pb-3 last:pb-0">
                {index < all.length - 1 && <span className="absolute left-[5px] top-4 h-[calc(100%-0.5rem)] w-px bg-line" aria-hidden />}
                <span
                  className={`mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full border-2 ${passed ? 'border-ink bg-ink' : 'border-line-strong bg-surface'}`}
                  aria-hidden
                />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                    <span className={passed ? 'font-medium text-ink' : 'text-text-secondary'}>{m.label}</span>
                    <span className="text-xs tabular-nums text-text-muted" title={formatDateTime(dateFromUnixSeconds(m.at)) ?? undefined}>
                      {m.at === null ? '—' : when(m.at, nowSec)}
                    </span>
                  </p>
                  <p className="text-xs text-text-muted">{m.note}</p>
                </div>
              </li>
            )
          })}
        </ol>
      </section>

      <section aria-label="金額">
        <h3 className="eyebrow mb-2">金額</h3>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3">
          <Field label={role === 'user' ? '供應商' : '付款人'}>
            <AddressText address={counterparty} />
          </Field>
          <Field label="上限">
            <Usdc value={ticket.maxCapAmount} />
          </Field>
          <Field label="實際用量">
            {ticket.actualAmount === null ? <span className="text-text-muted">尚未回報</span> : <Usdc value={ticket.actualAmount} />}
          </Field>
          <Field label="退回額度">
            {ticket.refundedAmount === null ? <span className="text-text-muted">—</span> : <Usdc value={ticket.refundedAmount} />}
          </Field>
          <Field label="手續費">
            <Usdc value={ticket.feeAmount} />
          </Field>
          <Field label="上鏈交易">
            <TxHashLink hash={ticket.onChainTxHash} explorer={explorer} />
          </Field>
        </dl>
      </section>

      {ticket.conflict && (
        <p className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
          鏈上結算金額與 Gateway 接受的用量不同：供應商對同一張憑證簽了兩個金額。兩份簽名可作為罰沒證據（D14）。
        </p>
      )}
      {ticket.lastRejectReason && <p className="text-xs text-amber-800">最近一次上鏈被拒絕：{ticket.lastRejectReason}</p>}

      {/* 上鏈結算與爭議 */}
      {settled && !ticket.legacy && (
        <section aria-label="鏈上結算與爭議">
          <h3 className="eyebrow mb-2">鏈上結算與爭議</h3>
          {settlement.view.state === 'loading' && <div className="skeleton h-16 w-full" />}
          {settlement.view.state === 'error' && <p className="text-xs text-red-700">無法取得結算狀態：{settlement.view.error.message}</p>}
          {sv && (
            <div className="space-y-3 rounded-lg border border-line p-3 text-sm">
              {sv.onChain === null && <p className="text-text-muted">鏈上狀態暫時無法取得（RPC 不可用）。</p>}
              {sv.onChain?.settled && (
                <p className="text-text-secondary">
                  鏈上紀錄：<span className="font-medium tabular-nums text-ink">{formatUsdc(sv.onChain.amount)} USDC</span>，
                  上鏈於 {formatDateTime(dateFromUnixSeconds(sv.onChain.postedAt)) ?? '—'}
                </p>
              )}
              {sv.dispute && (
                <p className="flex flex-wrap items-center gap-2">
                  <Scale size={14} className="text-text-muted" aria-hidden />
                  已有爭議
                  <StatusBadge tone={isDisputeOpen(sv.dispute.status) ? 'warning' : 'neutral'}>{sv.dispute.status}</StatusBadge>
                  <Link className="link text-xs" href={`/disputes?id=${sv.dispute.id}`}>
                    查看爭議
                  </Link>
                </p>
              )}
              {dp && !sv.dispute && (
                <p className="text-xs text-text-muted">
                  爭議窗口{nowSec <= dp.windowEndsAt ? `：${when(dp.windowEndsAt, nowSec)}截止` : '已結束'} · 全額爭議保證金{' '}
                  {formatUsdc(dp.bondForFullAmount)} USDC
                </p>
              )}
              {disputeOpenable && (
                <Link href={`/disputes?open=${ticket.macaroonId}`} className="btn-secondary btn-sm">
                  <Scale size={14} aria-hidden />
                  對這筆結算提出爭議
                </Link>
              )}
            </div>
          )}
        </section>
      )}

      {/* 結算證據 */}
      {!ticket.legacy && (
        <section aria-label="結算證據">
          <h3 className="eyebrow mb-2">結算證據</h3>
          <p className="mb-3 text-xs text-text-secondary">
            {role === 'provider'
              ? 'Gateway 失聯時，你可以用這份證據在結算期限前自行送鏈結算。請在 Gateway 正常時先下載保存。'
              : '包含你的授權簽名、Gateway 附署與供應商的用量回報，可在爭議或 Exit 挑戰時使用。'}
          </p>
          <button type="button" className="btn-secondary btn-sm" onClick={downloadEvidence} disabled={!canSign || evidenceState.busy}>
            <Download size={14} aria-hidden />
            {evidenceState.busy ? '等待錢包簽名…' : '簽名並下載證據（JSON）'}
          </button>
          {!canSign && <p className="mt-2 text-xs text-text-muted">需要以這張憑證的使用者或供應商錢包連線（唯讀檢視不能下載）。</p>}
          {evidenceState.done && <p className="mt-2 text-xs text-emerald-700">已下載。簽名只用於這次查詢，不授權任何資金操作。</p>}
          {evidenceState.error && <p className="mt-2 text-xs text-red-700">{evidenceState.error}</p>}
        </section>
      )}

      <section aria-label="識別碼" className="border-t border-line pt-4">
        <dl className="grid grid-cols-1 gap-3">
          <Field label="憑證 ID">
            <span className="inline-flex max-w-full items-center gap-1">
              <span className="address truncate" title={ticket.macaroonId}>
                {ticket.macaroonId}
              </span>
              <CopyButton value={ticket.macaroonId} label="複製憑證 ID" />
            </span>
          </Field>
          {ticket.macaroonIdHash && (
            <Field label="鏈上 macaroonId（bytes32）">
              <span className="inline-flex max-w-full items-center gap-1">
                <span className="address truncate" title={ticket.macaroonIdHash}>
                  {ticket.macaroonIdHash.slice(0, 18)}…{ticket.macaroonIdHash.slice(-6)}
                </span>
                <CopyButton value={ticket.macaroonIdHash} label="複製 macaroonId" />
              </span>
            </Field>
          )}
        </dl>
      </section>
    </div>
  )
}
