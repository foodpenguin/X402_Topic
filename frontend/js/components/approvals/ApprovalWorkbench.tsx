'use client'
import { t } from '@/libs/i18n'

/**
 * 一個請求的處理畫面：
 *   idle      看請求內容；按「在這個瀏覽器上處理」才會鎖定（打開頁面不鎖定）
 *   starting  鎖定、重新探測價格與端點、讀鏈核對供應商
 *   review    變更、警示、圈存上限、確認勾選、錢包條件；全部符合才能「核准並簽名」
 *   running   簽名、簽發、交付、輪詢
 *   finished  DONE／FAILED／UNKNOWN／REJECTED（settle402 另有「下載證據」）
 * 流程在 libs/agent-approval-flow.ts（ApprovalFlow）；這裡只負責呈現。
 * 簽名與憑證只存在這個元件的記憶體：重新整理或離開頁面後流程中斷。
 */
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Lock, PenLine, X } from 'lucide-react'
import EmbeddedMfaPanel from '@/js/components/approvals/EmbeddedMfaPanel'
import EvidenceButton from '@/js/components/approvals/EvidenceButton'
import {
  AckList,
  CapCard,
  ChangesNotice,
  Disclosures,
  FailurePanel,
  PayeeCard,
  PrepareCountdown,
  ProviderCard,
  ResultPanel,
  SummaryCard,
} from '@/js/components/approvals/ReviewParts'
import Notice from '@/js/components/status/Notice'
import FlowSteps from '@/js/components/tx/FlowSteps'
import ConfirmDialog from '@/js/components/ui/ConfirmDialog'
import { isRestartableFailure, startAvailability, startBlockMessage, type FlowStep as ApprovalStep, stepLabel } from '@/libs/agent-approval-flow'
import { signingBlockMessage, signingBlockReason } from '@/libs/agent-approval-wallet'
import { hasEvidenceBundle, isTerminalStatus, type ApprovalView, type ApprovalsApi } from '@/libs/agent-approvals'
import { walletText } from '@/lang/app'
import { explorerUrl } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import type { FlowStep as TxFlowStep } from '@/libs/hooks/useTxFlow'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useEvidenceCatchUp, type AgentEvidenceState } from '@/libs/hooks/useAgentEvidence'
import { useApprovalController, useAutoLogoutPreference } from '@/libs/hooks/useAgentApprovals'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useNowSec } from '@/libs/hooks/useNow'
import { useViewedAccount } from '@/libs/hooks/useViewedAccount'

/** 讓 FlowSteps（共用的步驟元件）顯示這個流程的步驟 */
function toTxSteps(steps: ApprovalStep[]): TxFlowStep[] {
  return steps.map((s) => ({ key: s.key, label: stepLabel(s.key), state: s.state, detail: s.detail, txHash: null }))
}

export default function ApprovalWorkbench({
  initial,
  owner,
  deviceId,
  api,
  sessionActive = true,
  evidence,
}: {
  initial: ApprovalView
  owner: string
  deviceId: string
  api: ApprovalsApi
  /** 登入代理服務的狀態仍有效；失效時這個畫面與進行中的流程（簽名、憑證都在記憶體）留著，重新登入同一個帳戶後可以按「重試」接續 */
  sessionActive?: boolean
  evidence: AgentEvidenceState
}) {
  const router = useRouter()
  const wallet = useActiveWallet()
  const { environment } = useEnvironment()
  const account = useViewedAccount()
  const [autoLogout, setAutoLogout] = useAutoLogoutPreference()
  const [passkeyOk, setPasskeyOk] = useState(false)
  const [confirmReject, setConfirmReject] = useState(false)
  /** 圈存上限欄位的內容是否合規（不合規時不能核准：流程裡留的是上一個合規的值，與欄位顯示的不同） */
  const [capValid, setCapValid] = useState(true)
  const nowSec = useNowSec(1_000)
  const ctl = useApprovalController({ view: initial, owner, deviceId, api, autoLogout })
  const { state } = ctl
  const view = state.view
  // 剛完成、本機還沒有證據的憑證：補同步一次
  useEvidenceCatchUp(evidence, hasEvidenceBundle(view) && view.macaroonId ? [view.macaroonId] : [])

  // 回到頁面時請求還在執行（例如上一次的頁面中途關掉）：接著輪詢，不重送任何東西
  useEffect(() => {
    if (initial.status === 'EXECUTING') ctl.watch()
    // 只在第一次載入時
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const availability = startAvailability(view, nowSec * 1000)
  const terminal = isTerminalStatus(view.status)
  const working = state.phase === 'starting' || state.phase === 'running'
  const open = !terminal

  const blockReason = signingBlockReason({
    hasPin: appConfig.deployment !== null,
    environmentReady: environment.status === 'ready',
    viewMode: account.mode,
    walletStatus: wallet.status,
    accountKind: wallet.accountKind,
    isEmbedded: wallet.isEmbedded,
    walletChainId: wallet.chainId,
    expectedChainId: appConfig.expectedChainId,
    passkeyEnrolled: passkeyOk,
  })

  const review = state.review
  const requiredAcks = review?.requiredAcks ?? []
  const acksDone = requiredAcks.every((key) => state.acks[key])
  const requestLive = nowSec * 1000 < view.fetchedAtMs + view.secondsLeft * 1000
  const canApprove = sessionActive && state.phase === 'review' && review !== null && blockReason === null && acksDone && capValid && review.blockers.length === 0 && requestLive
  const stepsShown = state.phase !== 'idle' || state.steps.some((s) => s.state !== 'pending')

  const retryLabel = state.failure && !state.failure.retryable ? t("重新開始") : state.failure?.cancelled ? t("再簽一次") : t("重試")
  const failure = state.failure
  const showRetry = failure !== null && (failure.retryable || isRestartableFailure(failure))
  // 「重試」與「核准」同一套把關：登入有效、需要簽名時錢包條件齊備、請求沒過期（憑證已簽發、只剩交付時，過期不影響）
  const retryBlock: string | null = (() => {
    if (!failure || !showRetry) return null
    if (!sessionActive) return t("登入已失效。請先重新登入，再按重試。")
    if (failure.needsSigner && blockReason !== null) return signingBlockMessage(blockReason)
    if (!requestLive && view.status !== 'CREDENTIAL_ISSUED') return startBlockMessage('expired')
    return null
  })()
  const canRetry = showRetry && retryBlock === null
  const canReject = sessionActive && open && view.status !== 'EXECUTING' && !working

  const walletAction = (() => {
    switch (blockReason) {
      case 'no_wallet':
        return (
          <button type="button" className="btn-primary btn-sm" onClick={() => (wallet.status === 'no-wallet' ? wallet.connectWallet() : wallet.login())} disabled={wallet.isLoginPending}>
            {wallet.isLoginPending ? walletText.connecting : walletText.connect}
          </button>
        )
      case 'wrong_chain':
        return (
          <button type="button" className="btn-primary btn-sm" onClick={() => void wallet.switchChain()} disabled={wallet.switchState.state === 'pending'}>
            {t("切換網路")}
          </button>
        )
      case 'read_only':
        return (
          <button type="button" className="btn-secondary btn-sm" onClick={() => account.setWatch(null)}>
            {t("結束唯讀檢視")}
          </button>
        )
      case 'kind_unknown':
        return (
          <button type="button" className="btn-secondary btn-sm" onClick={wallet.recheckAccountKind}>
            {t("重新確認")}
          </button>
        )
      default:
        return null
    }
  })()

  return (
    <div className="space-y-6">
      <SummaryCard view={view} chainHost={review?.provider?.chainHost ?? null} nowSec={nowSec} open={open} />

      {/* ── idle：看過請求之後，在這個瀏覽器上開始處理 ── */}
      {state.phase === 'idle' && open && (
        <section className="card" aria-labelledby="approval-start">
          <div className="card-header">
            <h2 id="approval-start" className="card-title">
              {t("處理這個請求")}
            </h2>
          </div>
          <div className="card-body space-y-4">
            {availability.can ? (
              <>
                <p className="text-sm text-text-secondary">{t("會鎖定給這個瀏覽器（約 5 分鐘）。不需要簽名，不會動用資金。")}</p>
                <button type="button" className="btn-primary" onClick={ctl.begin} disabled={!sessionActive || view.secondsLeft === 0}>
                  <Lock size={16} aria-hidden />
                  {t("在這個瀏覽器上處理")}
                </button>
              </>
            ) : availability.reason === 'executing' ? null : (
              <Notice tone="warning" title={t("這個瀏覽器現在不能處理")}>
                <p>{startBlockMessage(availability.reason)}</p>
              </Notice>
            )}
          </div>
        </section>
      )}

      {/* ── 步驟進度 ── */}
      {stepsShown && (
        <section className="card" aria-labelledby="approval-steps">
          <div className="card-header">
            <h2 id="approval-steps" className="card-title">
              {t("進度")}
            </h2>
          </div>
          <div className="card-body space-y-3">
            <FlowSteps steps={toTxSteps(state.steps)} status={working ? 'running' : failure ? 'failed' : state.phase === 'finished' ? 'done' : 'idle'} error={null} />
            {state.phase === 'running' && <PrepareCountdown state={state} nowSec={nowSec} />}
            {state.phase === 'running' && <p className="text-xs text-text-muted">{t("請不要關閉或重新整理這一頁。")}</p>}
          </div>
        </section>
      )}

      {failure && state.phase !== 'review' && (
        <FailurePanel failure={failure} onRetry={canRetry ? ctl.retry : null} retryLabel={retryLabel} retryBlockedReason={showRetry ? retryBlock : null} />
      )}
      {/* 失敗之後重試還要簽名：Email 錢包的 passkey 狀態與自動登出選項也要在這裡，錢包被登出之後才能重新登入再簽 */}
      {failure && state.phase === 'failed' && failure.needsSigner && retryBlock !== null && walletAction}
      {failure && state.phase === 'failed' && failure.needsSigner && wallet.isEmbedded && (
        <EmbeddedMfaPanel onChange={setPasskeyOk} autoLogout={autoLogout} onAutoLogoutChange={setAutoLogout} disabled={working} />
      )}

      {/* ── review：變更、核對、確認、錢包、核准 ── */}
      {state.phase === 'review' && review && (
        <>
          {review.hasChanges && <ChangesNotice changes={review.changes} />}
          {review.provider && <ProviderCard assessment={review.provider} provider={view.provider} />}
          {review.payee && <PayeeCard payee={review.payee} payTo={view.payTo} />}
          {view.kind === 'settle402' && <CapCard cap={review.cap} strict={review.cap.strict} onChange={ctl.setCap} onValidChange={setCapValid} disabled={working} />}
          {view.kind === 'settle402' && review.balance !== null && review.balance < review.cap.chosen && (
            <Notice tone="warning" title={t("Vault 的可動用餘額不足")}>
              <p>{t("請先入金或調低圈存上限。")}</p>
            </Notice>
          )}

          <Disclosures kind={view.kind} />

          <section className="card" aria-labelledby="approval-sign">
            <div className="card-header">
              <h2 id="approval-sign" className="card-title">
                {t("核准並簽名")}
              </h2>
            </div>
            <div className="card-body space-y-4">
              <AckList required={requiredAcks} acks={state.acks} onChange={ctl.setAck} disabled={working} />

              {wallet.isEmbedded && <EmbeddedMfaPanel onChange={setPasskeyOk} autoLogout={autoLogout} onAutoLogoutChange={setAutoLogout} disabled={working} />}

              {blockReason !== null && blockReason !== 'mfa_required' && (
                <Notice tone="warning" title={t("目前還不能簽名")} action={walletAction ?? undefined}>
                  <p>{signingBlockMessage(blockReason)}</p>
                </Notice>
              )}
              {blockReason === 'mfa_required' && (
                <p className="text-sm text-amber-800">{signingBlockMessage('mfa_required')}</p>
              )}
              {review.blockers.length > 0 && (
                <Notice tone="error" title={t("供應商核對沒有通過，不能核准")}>
                  <p>{t("請拒絕這個請求，或排除問題後重新確認。")}</p>
                </Notice>
              )}
              {failure && state.phase === 'review' && (
                <Notice tone="error">
                  <p>{failure.message}</p>
                </Notice>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className="btn-primary" onClick={ctl.approve} disabled={!canApprove || working} aria-busy={working ? 'true' : undefined}>
                  <PenLine size={16} aria-hidden />
                  {view.kind === 'settle402' ? t("核准並簽名（2 次）") : t("核准並簽名")}
                </button>
                <button type="button" className="btn-secondary" onClick={ctl.begin} disabled={working || !sessionActive}>
                  {t("重新確認")}
                </button>
                {canReject && (
                  <button type="button" className="btn-ghost" onClick={() => setConfirmReject(true)} disabled={working}>
                    <X size={16} aria-hidden />
                    {t("拒絕")}
                  </button>
                )}
              </div>
            </div>
          </section>
        </>
      )}

      {/* ── 結果（任何時候請求已結束或在執行）── */}
      {(terminal || view.status === 'EXECUTING') && (
        <ResultPanel
          view={view}
          pollTimedOut={state.pollTimedOut}
          warning={state.warning}
          explorer={explorerUrl(appConfig.expectedChainId ?? 0)}
          onRefresh={ctl.watch}
          busy={working}
        />
      )}

      {/* ── 下載證據（已結束的 settle402）── */}
      {hasEvidenceBundle(view) && <EvidenceButton view={view} ev={evidence} />}

      {/* ── 不在 review 時的拒絕與離開 ── */}
      {open && state.phase !== 'review' && canReject && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-ghost" onClick={() => setConfirmReject(true)}>
            <X size={16} aria-hidden />
            {t("拒絕這個請求")}
          </button>
        </div>
      )}
      {(state.phase === 'finished' || terminal) && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-secondary" onClick={() => router.push('/approvals')}>
            {t("回到清單")}
          </button>
        </div>
      )}

      <ConfirmDialog
        open={confirmReject}
        title={t("拒絕這個付款請求？")}
        confirmLabel={t("拒絕")}
        onCancel={() => setConfirmReject(false)}
        onConfirm={() => {
          setConfirmReject(false)
          ctl.reject()
        }}
      >
        <p>{t("Claude 會收到「已拒絕」。")}</p>
        {view.macaroonId !== null && <p>{t("已準備的憑證不會交付，圈存到期後才釋放。")}</p>}
      </ConfirmDialog>
    </div>
  )
}
