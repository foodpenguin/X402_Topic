'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 代簽付款詳情頁的區塊：請求摘要、倒數、變更提示、供應商與收款方、圈存上限、確認勾選、結果與失敗。純呈現；
 * 流程與狀態在 libs/agent-approval-flow.ts 與 ApprovalWorkbench。
 * 外部文字（Claude 的理由、供應商登記的端點、伺服器的失敗原因）一律只當資料顯示，不做成連結，也不據以信任請求。
 */
import { useEffect, useState, type ReactNode } from 'react'
import { AlertTriangle, ShieldAlert } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { AddressText, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import AllowlistBadge from '@/js/components/approvals/AllowlistBadge'
import { formatCountdown, kindLabel, statusTone } from '@/js/components/approvals/ApprovalList'
import {
  findingMessage,
  parseCapInput,
  secondsRemaining,
  statusLabel,
  stepLabel,
  type AckKey,
  type CapRange,
  type Finding,
  type FlowFailure,
  type FlowState,
  type PayeeAssessment,
  type ProviderAssessment,
  type ReviewChanges,
} from '@/libs/agent-approval-flow'
import { describeApprovalCode, type ApprovalView } from '@/libs/agent-approvals'
import { dateFromUnixSeconds, formatDateTime, formatUnitsExact, USDC_DECIMALS } from '@/libs/format'

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
      <dt className="text-xs font-medium text-text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-ink">{children}</dd>
    </div>
  )
}

/** 請求本身的到期倒數（以取得檢視當下的伺服器剩餘秒數推算） */
export function ExpiryCountdown({ view, nowSec }: { view: ApprovalView; nowSec: number }) {
  const left = secondsRemaining(view, nowSec * 1000)
  const urgent = left > 0 && left <= 60
  return (
    <p role="timer" aria-live="off" className={`text-sm font-medium ${left === 0 ? 'text-red-700' : urgent ? 'text-amber-800' : 'text-text-secondary'}`}>
      {left > 0 ? t("請求在 {0} 後到期", formatCountdown(left)) : t("請求已到期")}
    </p>
  )
}

// ── 請求摘要 ────────────────────────────────────────────────────────────────

export function SummaryCard({ view, chainHost, nowSec, open }: { view: ApprovalView; chainHost: string | null; nowSec: number; open: boolean }) {
  const exact = view.kind === 'exact'
  return (
    <section className="card" aria-labelledby="approval-summary">
      <div className="card-header">
        <h2 id="approval-summary" className="card-title">
          {t("請求內容")}
        </h2>
        <StatusBadge tone={statusTone(view.status)}>{statusLabel(view.status)}</StatusBadge>
      </div>
      <div className="card-body space-y-4">
        {open && <ExpiryCountdown view={view} nowSec={nowSec} />}
        <dl className="space-y-3">
          <Row label={t("付款方式")}>
            <span className="font-medium">{kindLabel(view.kind)}</span>
          </Row>
          <Row label={exact ? t("目標網址") : t("服務端點")}>
            <span className="break-all font-mono text-xs">{view.endpointUrl}</span>
          </Row>
          {!exact && chainHost && (
            <Row label={t("鏈上登記的主機")}>
              <span className="font-medium">{chainHost}</span>
            </Row>
          )}
          <Row label={t("呼叫")}>
            <span className="break-all font-mono text-xs">
              {view.method} {view.path || '/'}
            </span>
          </Row>
          {!exact && view.provider && (
            <Row label={t("供應商")}>
              <AddressText address={view.provider} full />
            </Row>
          )}
          {exact && view.payTo && (
            <Row label={t("收款地址")}>
              <AddressText address={view.payTo} full />
            </Row>
          )}
          <Row label={exact ? t("本次付款金額") : t("單次價格")}>
            <Usdc value={view.pricePerCall} className="font-semibold" />
          </Row>
          {!exact && (
            <Row label={view.strict ? t("圈存上限") : t("圈存上限（建議）")}>
              {/* 嚴格模式實際簽的圈存上限就是單次價格（不是服務建議的上限）；非嚴格才顯示服務建議的上限 */}
              <Usdc value={view.strict ? view.pricePerCall : view.suggestedCap} />
            </Row>
          )}
          <Row label={t("模式")}>
            {exact ? t("一次性付款") : view.strict ? t("嚴格：上限等於單次價格，只試一次") : t("非嚴格：憑證可重複使用到上限或到期")}
          </Row>
          <Row label={t("提出的 Claude 連線")}>
            <span className="break-all font-mono text-xs">{view.clientId}</span>
          </Row>
          <Row label={t("Claude 的理由（不可信）")}>
            {view.reason ? <span className="whitespace-pre-wrap break-words">{view.reason}</span> : <span className="text-text-muted">{t("沒有提供")}</span>}
          </Row>
          <Row label={t("提出時間")}>{formatDateTime(new Date(view.createdAtMs)) ?? '—'}</Row>
          <Row label={t("請求編號")}>
            <span className="break-all font-mono text-xs">{view.id}</span>
          </Row>
        </dl>
      </div>
    </section>
  )
}

// ── 變更 ────────────────────────────────────────────────────────────────────

/** 價格、端點、收款方在處理期間改變了：醒目提示，要擁有者重新確認 */
export function ChangesNotice({ changes }: { changes: ReviewChanges }) {
  return (
    <Notice tone="warning" title={t("條件改變了，請重新確認")}>
      <ul className="list-disc space-y-1 pl-5">
        {changes.price && (
          <li>
            {tn("單次價格從 {0} 變成 {1}。", <Usdc key="from" value={changes.price.from} className="font-semibold" />, <Usdc key="to" value={changes.price.to} className="font-semibold" />)}
          </li>
        )}
        {changes.endpoint && (
          <li>
            {t("供應商的端點改變了：")} <span className="break-all font-mono text-xs">{changes.endpoint.from || '—'}</span> → <span className="break-all font-mono text-xs">{changes.endpoint.to}</span>
          </li>
        )}
        {changes.provider && (
          <li>
            {t("供應商改變了：")} <span className="break-all font-mono text-xs">{changes.provider.from || '—'}</span> → <span className="break-all font-mono text-xs">{changes.provider.to || '—'}</span>
          </li>
        )}
        {changes.mode && <li>{changes.mode.to ? t("模式改為嚴格。") : t("模式改為非嚴格。")}</li>}
        {changes.payTo && (
          <li>
            {t("收款地址改變了：")} <span className="break-all font-mono text-xs">{changes.payTo.from || '—'}</span> → <span className="break-all font-mono text-xs">{changes.payTo.to}</span>
          </li>
        )}
      </ul>
    </Notice>
  )
}

// ── 供應商與收款方 ───────────────────────────────────────────────────────────

function FindingNotice({ finding }: { finding: Finding }) {
  const tone = finding.level === 'danger' ? 'error' : finding.level === 'warn' ? 'warning' : 'info'
  return (
    <Notice tone={tone}>
      <p className="flex items-start gap-2">
        {finding.level === 'danger' ? <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden /> : finding.level === 'warn' ? <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden /> : null}
        <span>{findingMessage(finding)}</span>
      </p>
    </Notice>
  )
}

/** 供應商的鏈上資料：Registry 狀態、質押、註冊時間、端點；主機以鏈上為準 */
export function ProviderCard({ assessment, provider }: { assessment: ProviderAssessment; provider: string | null }) {
  const c = assessment.onchain
  return (
    <section className="card" aria-labelledby="approval-provider">
      <div className="card-header">
        <h2 id="approval-provider" className="card-title">
          {t("供應商（鏈上）")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        {c ? (
          <dl className="space-y-3">
            {provider && (
              <Row label={t("供應商")}>
                <AddressText address={provider} full />
                {assessment.allowlisted && <div className="mt-1"><AllowlistBadge entry={assessment.allowlisted} /></div>}
              </Row>
            )}
            <Row label={t("鏈上登記的主機")}>
              <span className="font-medium">{assessment.chainHost ?? '—'}</span>
            </Row>
            <Row label={t("鏈上登記的端點")}>
              <span className="break-all font-mono text-xs">{c.endpointUrl || '—'}</span>
            </Row>
            <Row label={t("Registry 狀態")}>{!c.registered ? t("沒有註冊") : c.isActive ? t("已註冊，啟用中") : t("已註冊，但已停用")}</Row>
            <Row label={t("質押")}>
              <Usdc value={c.stakeAmount.toString()} />
            </Row>
            <Row label={t("註冊時間")}>{c.registeredAt > 0 ? formatDateTime(dateFromUnixSeconds(c.registeredAt)) ?? '—' : '—'}</Row>
          </dl>
        ) : null}
        {assessment.findings.length > 0 ? (
          <div className="space-y-2">
            {assessment.findings.map((f) => (
              <FindingNotice key={f.code} finding={f} />
            ))}
          </div>
        ) : (
          <p className="text-sm text-text-secondary">{t("鏈上資料與請求一致。")}</p>
        )}
      </div>
    </section>
  )
}

/** exact 的收款方：收款地址由代理服務轉述，無法獨立驗證，要擁有者自己確認 */
export function PayeeCard({ payee, payTo }: { payee: PayeeAssessment; payTo: string | null }) {
  return (
    <section className="card" aria-labelledby="approval-payee">
      <div className="card-header">
        <h2 id="approval-payee" className="card-title">
          {t("收款方")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        <dl className="space-y-3">
          <Row label={t("目標主機")}>{payee.host ?? '—'}</Row>
          <Row label={t("收款地址")}>
            <AddressText address={payTo} full />
            {payee.allowlisted && <div className="mt-1"><AllowlistBadge entry={payee.allowlisted} /></div>}
          </Row>
        </dl>
        <FindingNotice finding={payee.finding} />
      </div>
    </section>
  )
}

// ── 圈存上限 ────────────────────────────────────────────────────────────────

export function CapCard({
  cap,
  strict,
  onChange,
  onValidChange,
  disabled,
}: {
  cap: CapRange
  strict: boolean
  onChange: (value: bigint) => boolean
  /** 欄位目前的內容是否合規；不合規時畫面要停用核准（流程裡留的仍是上一個合規的值，不能讓它被簽出去） */
  onValidChange?: (valid: boolean) => void
  disabled: boolean
}) {
  const [text, setText] = useState(() => formatUnitsExact(cap.chosen, USDC_DECIMALS, { group: false }))
  const [error, setError] = useState<string | null>(null)
  // 價格改變（重新探測）或回到 review 之後，上限跟著更新
  useEffect(() => {
    setText(formatUnitsExact(cap.chosen, USDC_DECIMALS, { group: false }))
    setError(null)
    onValidChange?.(true)
    // 只在上限範圍或已接受的值改變時重設
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cap.chosen, cap.min, cap.max])
  // 離開這張卡（核准、換階段）時恢復成合規，不把停用狀態留給下一個畫面
  useEffect(() => () => onValidChange?.(true), [onValidChange])

  const edit = (value: string) => {
    setText(value)
    const parsed = parseCapInput(cap, value)
    if (!parsed.ok && parsed.code === 'invalid_amount') {
      setError(t("請輸入金額，小數最多 6 位。"))
      onValidChange?.(false)
      return
    }
    if (!parsed.ok || !onChange(parsed.cap)) {
      setError(t("上限要介於 {0} 與 {1} USDC 之間。", formatUnitsExact(cap.min, USDC_DECIMALS, { group: false }), formatUnitsExact(cap.max, USDC_DECIMALS, { group: false })))
      onValidChange?.(false)
      return
    }
    setError(null)
    onValidChange?.(true)
  }

  return (
    <section className="card" aria-labelledby="approval-cap">
      <div className="card-header">
        <h2 id="approval-cap" className="card-title">
          {t("圈存上限")}
        </h2>
      </div>
      <div className="card-body space-y-3">
        {strict ? (
          <p className="text-sm text-text-secondary">
            {tn("嚴格模式：上限固定為單次價格 {0}，只試一次。", <Usdc key="cap" value={cap.chosen.toString()} className="font-semibold" />)}
          </p>
        ) : (
          <>
            <label className="block space-y-1.5">
              <span className="label">{t("圈存上限（USDC）")}</span>
              <input
                className="input max-w-[14rem] tabular-nums"
                inputMode="decimal"
                autoComplete="off"
                value={text}
                disabled={disabled}
                onChange={(event) => edit(event.target.value)}
                aria-invalid={error ? 'true' : undefined}
              />
            </label>
            <p className="text-xs text-text-muted">
              {t("可調低，範圍 {0} 至 {1} USDC。", formatUnitsExact(cap.min, USDC_DECIMALS), formatUnitsExact(cap.max, USDC_DECIMALS))}
            </p>
            {error && (
              <p role="alert" className="text-sm text-red-700">
                {error}
              </p>
            )}
          </>
        )}
        <p className="text-sm text-text-secondary">
          {t("供應商最多可取走這個上限，與實際用量無關；追索只能走爭議。")}
        </p>
      </div>
    </section>
  )
}

// ── 確認勾選 ────────────────────────────────────────────────────────────────

const ACK_TEXT: Record<AckKey, () => string> = {
  changes: () => t("我看到了變更，同意用新條件付款。"),
  provider: () => t("我看過供應商的警示，仍要核准。"),
  payee: () => t("我確認過這個收款地址是對的。"),
}

export function AckList({ required, acks, onChange, disabled }: { required: AckKey[]; acks: Record<AckKey, boolean>; onChange: (key: AckKey, value: boolean) => void; disabled: boolean }) {
  if (required.length === 0) return null
  return (
    <fieldset className="space-y-2 rounded-[12px] bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <legend className="sr-only">{t("需要你確認的警示")}</legend>
      <p className="font-medium">{t("勾選之後才能核准：")}</p>
      {required.map((key) => (
        <label key={key} className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={acks[key]} disabled={disabled} onChange={(event) => onChange(key, event.target.checked)} />
          <span>{ACK_TEXT[key]()}</span>
        </label>
      ))}
    </fieldset>
  )
}

// ── 揭露 ────────────────────────────────────────────────────────────────────

export function Disclosures({ kind }: { kind: ApprovalView['kind'] }) {
  return (
    <ul className="list-disc space-y-1 pl-5 text-xs text-text-secondary">
      <li>{kind === 'settle402' ? t("你簽的是「供應商與最高金額」，看不到實際的請求內容。") : t("款項直接付給收款地址，沒有爭議與 Exit 保障。")}</li>
      <li>{t("錢包顯示的是原始整數（1000000 = 1 USDC）。")}</li>
    </ul>
  )
}

// ── 結果與失敗 ───────────────────────────────────────────────────────────────

/** 伺服器的失敗碼 → 句子；碼之後附上伺服器寫的原因（可能含外部內容，只當附註） */
function FailureCodeText({ code, reason, details, showMessage = true }: { code: string; reason: string | null; details?: Record<string, unknown>; showMessage?: boolean }) {
  return (
    <>
      {showMessage && <p>{describeApprovalCode(code, details)}</p>}
      <p className="text-xs text-text-muted">
        {t("錯誤碼 {0}", code)}
        {reason ? <> · <span className="break-words">{reason}</span> {t("（伺服器的說明，不可信）")}</> : null}
      </p>
    </>
  )
}

export function ResultPanel({
  view,
  pollTimedOut,
  warning,
  explorer,
  onRefresh,
  busy,
}: {
  view: ApprovalView
  pollTimedOut: boolean
  warning: string | null
  explorer: string | null
  onRefresh: () => void
  busy: boolean
}) {
  const r = view.result
  const credentialHeld = view.kind === 'settle402' && view.macaroonId !== null
  switch (view.status) {
    case 'DONE':
      return (
        <Notice tone="info" title={t("已完成")}>
          {view.kind === 'settle402' ? (
            <>
              <p>
                {t("供應商回應 HTTP {0}。", r?.httpStatus ?? '—')}
                {r?.ok === false ? ` ${t("（不是成功的回應）")}` : ''}
              </p>
              <p>
                {t("這次累計花費")} <Usdc value={r?.spent ?? null} /> {r?.seq ? t("· 票根序號 {0}", r.seq) : ''}
              </p>
            </>
          ) : (
            <>
              <p>{t("已送出轉帳授權，服務回應 HTTP {0}。", r?.httpStatus ?? '—')}</p>
              <p>
                {t("付款金額")} <Usdc value={r?.amount ?? view.pricePerCall} /> {t("· 交易")} <TxHashLink hash={r?.transaction ?? null} explorer={explorer} />
              </p>
            </>
          )}
        </Notice>
      )
    case 'FAILED':
      return (
        <Notice tone="error" title={t("失敗")}>
          {view.failure ? <FailureCodeText code={view.failure.code} reason={view.failure.reason} /> : <p>{t("請求失敗。")}</p>}
          {credentialHeld && <p>{t("圈存會在憑證到期後釋放。")}</p>}
        </Notice>
      )
    case 'UNKNOWN':
      return (
        <Notice tone="warning" title={t("結果不明")}>
          <p>{t("結果不明，不會自動重送；請求可能已送到供應商。")}</p>
          {view.failure && <FailureCodeText code={view.failure.code} reason={view.failure.reason} showMessage={false} />}
          <p>{t("可到「支付憑證」頁查詢；有疑問走爭議。")}</p>
        </Notice>
      )
    case 'REJECTED':
      return (
        <Notice tone="info" title={t("已拒絕")}>
          <p>{t("Claude 會收到「已拒絕」。")}</p>
          {warning && <p>{t("已簽發的憑證仍鎖定到期限。")}</p>}
          {credentialHeld && !warning && <p>{t("已準備的憑證到期後釋放圈存。")}</p>}
        </Notice>
      )
    case 'EXPIRED':
      return (
        <Notice tone="info" title={t("已過期")}>
          <p>{t("請 Claude 重新發起。")}</p>
        </Notice>
      )
    case 'EXECUTING':
      return (
        <Notice
          tone="info"
          title={pollTimedOut ? t("還在執行") : t("代理服務正在執行")}
          action={
            <button type="button" className="btn-secondary btn-sm" onClick={onRefresh} disabled={busy}>
              {t("重新整理")}
            </button>
          }
        >
          <p>{pollTimedOut ? t("還沒有結果，請求仍在執行，不會重送。可稍後重新整理。") : t("已交付，等待供應商回應…")}</p>
        </Notice>
      )
    default:
      return null
  }
}

export function FailurePanel({ failure, onRetry, retryLabel, retryBlockedReason }: { failure: FlowFailure; onRetry: (() => void) | null; retryLabel: string; retryBlockedReason?: string | null }) {
  return (
    <Notice
      tone={failure.cancelled ? 'info' : 'error'}
      title={failure.cancelled ? t("你取消了簽名") : t("沒有完成")}
      action={
        onRetry ? (
          <button type="button" className="btn-primary btn-sm" onClick={onRetry}>
            {retryLabel}
          </button>
        ) : undefined
      }
    >
      <p>{failure.message}</p>
      {failure.cancelled && <p>{t("沒有簽名，也沒有送出任何東西。可以再按一次。")}</p>}
      {retryBlockedReason && <p className="text-sm text-amber-800">{retryBlockedReason}</p>}
      {failure.step && <p className="text-xs">{t("停在：{0}", stepLabel(failure.step))}</p>}
      {failure.code && <p className="text-xs text-text-muted">{t("錯誤碼 {0}", failure.code)}</p>}
    </Notice>
  )
}

/** 已簽發之前的 prepare 倒數：Gateway 配發的憑證在這個時間之前沒簽發就會被取消 */
export function PrepareCountdown({ state, nowSec }: { state: FlowState; nowSec: number }) {
  if (state.prepareDeadlineSec === null) return null
  const serverNow = nowSec + (state.serverOffsetMs ?? 0) / 1000
  const left = Math.max(0, Math.floor(state.prepareDeadlineSec - serverNow))
  return (
    <p role="timer" aria-live="off" className={`text-sm font-medium ${left <= 30 ? 'text-red-700' : 'text-amber-800'}`}>
      {left > 0 ? t("憑證在 {0} 後逾時，請盡快簽名。", formatCountdown(left)) : t("憑證已逾時。")}
    </p>
  )
}
