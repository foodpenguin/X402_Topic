'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 一份支出委託：狀態與操作、額度條（已用、占用、剩餘）、一行重點（今天次數、單張上限、到期）、
 * 政策（允許的供應商以名稱與端點列出，付款限制一行），其餘（委派金鑰、每小時張數、回報 0 的占用、政策雜湊）收在「詳細資料」；標題列保留委託的短雜湊，多份委託時才分得出來。
 * 剩餘額度可以是負的，原樣顯示；Gateway 的額度資料還沒載入時顯示未知（不是 0）。
 * 政策的代理區塊（單次價格上限、每日次數、單張圈存上限）在錢包只看得到雜湊，所以在這裡逐項列出。
 */
import MandatePolicyForm, { type DirectoryState, type PaidProviders } from '@/js/components/agent/MandatePolicyForm'
import ProviderIdentity from '@/js/components/agent/ProviderIdentity'
import { AddressText, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import type { ProviderSummary } from '@/libs/api/types'
import { formatDateTime, shortAddress } from '@/libs/format'
import type { PolicyInfo } from '@/libs/hooks/useMandates'
import type { PolicyInput } from '@/libs/mandate-flow'
import { findChoice, providerChoices } from '@/libs/mandate-providers'
import type { DeploymentScope } from '@/libs/query-keys'
import { quotaShares, statusTone, ZERO_REPORT_WARN_PERCENT, type MandateRow, type MandateStatus } from '@/libs/mandate-view'

function statusLabel(status: MandateStatus, pause: MandateRow['pause']): string {
  switch (status) {
    case 'draft':
      return t("設定中")
    case 'active':
      return t("使用中")
    case 'paused':
      return pause === 'reconcile' ? t("暫停（對帳中）") : t("已停用")
    case 'revoked':
      return t("已撤銷")
    case 'expired':
      return t("已過期")
  }
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-1.5">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd className="min-w-0 text-xs text-ink">{children}</dd>
    </div>
  )
}

const when = (sec: number | null): string => (sec === null ? '—' : formatDateTime(new Date(sec * 1000)) ?? '—')
const day = (sec: number | null): string => (sec === null ? '—' : (formatDateTime(new Date(sec * 1000)) ?? '—').slice(0, 10))

/** 額度條：已用（深色）＋占用（金黃）＋剩餘（底色），下面一行數字 */
function QuotaBar({ row, loading }: { row: MandateRow; loading: boolean }) {
  const f = row.fields
  if (loading && row.gateway === null) return <div className="skeleton h-12 w-full" aria-busy="true" />
  const shares = quotaShares(f.totalCap, row.used, row.held)
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm text-ink">
          {tn("剩餘 {0}", <Usdc key="remaining" className="font-semibold" value={row.remaining} />)}
          <span className="text-text-muted"> / {tn("總額 {0}", <Usdc key="total" value={f.totalCap} />)}</span>
        </p>
        <p className="text-xs text-text-muted">
          <span className="mr-1 inline-block h-2 w-2 bg-ink align-middle" aria-hidden />
          {tn("已用 {0}", <Usdc key="used" value={row.used} />)}
          <span className="ml-3 mr-1 inline-block h-2 w-2 bg-marigold align-middle" aria-hidden />
          {tn("占用中 {0}", <Usdc key="held" value={row.held} />)}
        </p>
      </div>
      <div className="flex h-2 w-full overflow-hidden bg-surface-muted" role="img" aria-label={t("額度使用情形")}>
        {shares && (
          <>
            <span className="h-full bg-ink" style={{ width: `${shares.used}%` }} />
            <span className="h-full bg-marigold" style={{ width: `${shares.held}%` }} />
          </>
        )}
      </div>
    </div>
  )
}

function PolicyBlock({
  info,
  allowlist,
  scope,
  directory,
  directoryState,
}: {
  info: PolicyInfo
  allowlist: readonly AllowlistEntry[]
  scope: DeploymentScope | null
  directory: readonly ProviderSummary[]
  directoryState: DirectoryState
}) {
  if (info.status === 'loading') return <div className="skeleton h-16 w-full" aria-busy="true" />
  if (info.status === 'error' || !info.doc) return <p className="text-xs text-red-800">{t("讀不到政策內容。")}</p>
  const doc = info.doc
  const providers = doc.allowedProviders
  const choices = providerChoices({ directory, allowlist, selected: providers })
  return (
    <div className="space-y-2 rounded-[12px] bg-surface-subtle p-3">
      <p className="text-xs font-semibold text-text-secondary">{t("Claude 可以自主付款給")}</p>
      {providers.length === 0 ? (
        <p className="text-sm text-text-muted">{t("沒有供應商（已停用）")}</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {providers.map((p) => {
            const c = findChoice(choices, p)
            return (
              <li key={p} className="rounded-[8px] border border-line bg-surface px-2.5 py-1.5">
                {c ? <ProviderIdentity choice={c} scope={scope} directoryLoading={directoryState === 'loading'} compact /> : <span className="font-mono text-xs">{shortAddress(p)}</span>}
              </li>
            )
          })}
        </ul>
      )}
      <p className="text-xs text-text-secondary">
        {tn(
          "每次最多 {0}　·　每張憑證最多圈存 {1}　·　每天最多 {2} 次",
          <Usdc key="price" value={doc.agent.maxPricePerCall} />,
          <Usdc key="cap" value={doc.agent.threshold.maxCapPerCredential} />,
          <span key="calls">{doc.agent.maxCallsPerDay}</span>,
        )}
      </p>
      {!info.verified && <p className="text-xs text-red-800">{t("政策雜湊與 Gateway 回報的不一致，先不要信任。")}</p>}
    </div>
  )
}

export default function MandateItem({
  row,
  policy,
  allowlist,
  scope,
  directory,
  directoryState,
  paid,
  addProviders,
  domId,
  gatewayLoading,
  busy,
  canSign,
  openPolicy,
  onOpenPolicy,
  onSavePolicy,
  onStop,
  onRevoke,
  onRetire,
}: {
  row: MandateRow
  policy: PolicyInfo | undefined
  allowlist: readonly AllowlistEntry[]
  /** 部署範圍（逐一查詢不在目錄第一頁的供應商）；環境未就緒為 null */
  scope: DeploymentScope | null
  /** Gateway 的供應商目錄（第一頁）：顯示與選取供應商時核對名稱與端點 */
  directory: readonly ProviderSummary[]
  directoryState: DirectoryState
  /** 付過款的供應商（選擇供應商視窗的第一個來源） */
  paid: PaidProviders
  /** 打開政策表單時預先加入的供應商（從供應商頁按「加入支出委託」） */
  addProviders?: readonly string[]
  /** 項目元素的 id（從供應商頁帶來時捲到畫面上） */
  domId?: string
  gatewayLoading: boolean
  /** 有動作正在進行（同一時間只做一件事） */
  busy: boolean
  /** 可以簽名（外部錢包、EOA、已釘選） */
  canSign: boolean
  openPolicy: boolean
  onOpenPolicy: (open: boolean) => void
  onSavePolicy: (input: PolicyInput) => void
  onStop: () => void
  onRevoke: () => void
  onRetire: () => void
}) {
  const f = row.fields
  const unknown = row.gateway === null
  const doc = policy?.doc ?? null
  const limit = doc?.agent.maxCallsPerDay ?? null
  const zeroWarn = row.zeroReportPercent !== null && row.zeroReportPercent >= ZERO_REPORT_WARN_PERCENT
  const dead = row.status === 'revoked' || row.status === 'expired'
  // 已有政策時，表單要以現行政策為起點：讀到之前不畫表單（表單只在建立時取初始值，用預設值開始會在儲存時蓋掉現行政策）
  const hasPolicy = !!row.gateway?.policy
  const policyBase: 'ready' | 'loading' | 'error' = !hasPolicy || policy?.status === 'ready' ? 'ready' : policy?.status === 'error' ? 'error' : 'loading'
  const needsKeyRetire = dead && row.service.status !== 'RETIRED'
  const policyOpen = openPolicy || row.nextStep === 'policy'
  const canEditPolicy = (row.status === 'active' || row.status === 'paused') && !!row.gateway?.policy

  return (
    <li id={domId} className={`space-y-3 py-5 ${dead ? 'opacity-80' : ''}`} aria-label={t("委託 {0}", shortAddress(row.mandateHash) ?? row.mandateHash)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={statusTone(row.status)}>{statusLabel(row.status, row.pause)}</StatusBadge>
          <span className="font-mono text-xs text-text-muted" title={row.mandateHash}>
            {shortAddress(row.mandateHash)}
          </span>
          <span className="text-xs text-text-muted">{t("到期 {0}", day(f.expiresAt))}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEditPolicy && (
            <button type="button" className="btn-secondary btn-sm" onClick={() => onOpenPolicy(!policyOpen)} disabled={busy || !canSign} aria-expanded={policyOpen}>
              {policyOpen ? t("收起政策") : t("改政策")}
            </button>
          )}
          {row.status === 'active' && (
            <button type="button" className="btn-secondary btn-sm" onClick={onStop} disabled={busy || !canSign || !row.canStop}>
              {t("緊急停用")}
            </button>
          )}
          {row.canRevoke && !dead && (
            <button type="button" className="btn-secondary btn-sm" onClick={onRevoke} disabled={busy}>
              {row.nextStep === 'register' ? t("丟棄") : t("撤銷")}
            </button>
          )}
          {needsKeyRetire && (
            <button type="button" className="btn-secondary btn-sm" onClick={onRetire} disabled={busy}>
              {t("銷毀金鑰")}
            </button>
          )}
        </div>
      </div>

      {row.status === 'draft' && row.nextStep === 'register' && <p className="text-xs text-text-muted">{t("還沒登記完成。登記截止：{0}", when(f.registerBy))}</p>}
      {row.pause === 'reconcile' && row.gateway?.pausedReason && <p className="text-xs text-amber-800">{t("Gateway 對帳暫停簽發：{0}", row.gateway.pausedReason)}</p>}

      <QuotaBar row={row} loading={gatewayLoading} />
      {unknown && !gatewayLoading && <p className="text-xs text-text-muted">{t("Gateway 的額度資料暫時讀不到。")}</p>}

      <p className="text-xs text-text-secondary">
        {limit === null ? t("今天 {0} 次", row.todayCalls) : t("今天 {0} / {1} 次", row.todayCalls, limit)}
        {'　·　'}
        {tn("單張上限 {0}", <Usdc key="perLock" value={f.maxPerLock} />)}
        {zeroWarn && row.zeroReport !== null && (
          <span className="text-amber-800">
            {'　·　'}
            {tn("回報 0 的占用 {0}（{1}%）", <Usdc key="zero" value={row.zeroReport} />, row.zeroReportPercent)}
          </span>
        )}
      </p>

      {row.gateway?.policy && (policy ? <PolicyBlock info={policy} allowlist={allowlist} scope={scope} directory={directory} directoryState={directoryState} /> : <div className="skeleton h-16 w-full" aria-busy="true" />)}
      {row.gateway?.policy === null && row.status === 'draft' && row.nextStep === 'policy' && <p className="text-sm text-ink">{t("下一步：設定政策。沒有政策不能付款。")}</p>}

      {policyOpen && canSign && !dead && policyBase === 'loading' && <p className="text-xs text-text-muted" role="status">{t("正在讀取現行政策…")}</p>}
      {policyOpen && canSign && !dead && policyBase === 'error' && <p className="text-xs text-red-800">{t("讀不到現行政策，暫時不能修改。")}</p>}
      {policyOpen && canSign && !dead && policyBase === 'ready' && (
        <MandatePolicyForm
          // 預先加入的供應商只在表單建立時帶入：換了就重新建立表單
          key={(addProviders ?? []).join(',')}
          maxPerLock={f.maxPerLock}
          current={doc}
          allowlist={allowlist}
          scope={scope}
          directory={directory}
          directoryState={directoryState}
          paid={paid}
          addProviders={addProviders}
          busy={busy}
          disabled={!canSign}
          onSubmit={onSavePolicy}
          onCancel={row.nextStep === 'policy' ? undefined : () => onOpenPolicy(false)}
        />
      )}

      <details className="text-xs">
        <summary className="cursor-pointer text-text-muted">{t("詳細資料")}</summary>
        <dl className="mt-1 divide-y divide-line">
          <Detail label={t("委派金鑰")}>
            <AddressText address={row.delegateAddress} />
          </Detail>
          <Detail label={t("到期")}>{when(f.expiresAt)}</Detail>
          {doc && <Detail label={t("每小時簽發")}>{t("{0} 張，每個供應商 {1} 張", doc.maxIssuedPerHour, doc.maxIssuedPerProviderPerHour)}</Detail>}
          <Detail label={t("回報 0 的占用")}>
            {row.zeroReport === null ? '—' : <Usdc value={row.zeroReport} />}
            {row.zeroReportPercent !== null && row.zeroReport !== null && row.zeroReport !== '0' && <span className="ml-1 text-text-muted">{t("（{0}%）", row.zeroReportPercent)}</span>}
          </Detail>
          {policy?.doc && policy.status !== 'loading' && (
            <Detail label={t("政策")}>{policy.verified ? t("第 {0} 版，雜湊 {1} 已核對", policy.doc.version, shortAddress(policy.hash) ?? '') : t("雜湊不一致")}</Detail>
          )}
        </dl>
      </details>
    </li>
  )
}
