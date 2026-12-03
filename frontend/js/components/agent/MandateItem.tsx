'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 一份支出委託：狀態、額度（總額、已用、占用、剩餘）、今天的呼叫次數、到期、政策摘要與操作。
 * 剩餘額度可以是負的，原樣顯示；Gateway 的額度資料還沒載入時顯示未知（不是 0）。
 * 政策的代理區塊（單次價格上限、每日次數、單張圈存上限）在錢包只看得到雜湊，所以在這裡逐項列出。
 */
import MandatePolicyForm from '@/js/components/agent/MandatePolicyForm'
import { AddressText, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import { matchAllowlist } from '@/libs/agent-allowlist'
import { policySummaryRows } from '@/libs/agent-policy'
import { formatDateTime, shortAddress } from '@/libs/format'
import type { PolicyInfo } from '@/libs/hooks/useMandates'
import type { PolicyInput } from '@/libs/mandate-flow'
import { statusTone, ZERO_REPORT_WARN_PERCENT, type MandateRow, type MandateStatus } from '@/libs/mandate-view'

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

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd className="text-sm text-ink">{children}</dd>
    </div>
  )
}

const when = (sec: number | null): string => (sec === null ? '—' : formatDateTime(new Date(sec * 1000)) ?? '—')

function PolicySummary({ info, allowlist }: { info: PolicyInfo; allowlist: readonly AllowlistEntry[] }) {
  if (info.status === 'loading') return <div className="skeleton h-16 w-full" aria-busy="true" />
  if (info.status === 'error' || !info.doc) return <p className="text-xs text-red-800">{t("讀不到政策內容。")}</p>
  const rows = policySummaryRows(info.doc)
  const by = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, string | number | string[]>
  const providers = by.providers as string[]
  return (
    <div className="space-y-2">
      <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
        <Stat label={t("允許的供應商")}>
          {providers.length === 0 ? (
            <span className="text-text-muted">{t("無（已停用）")}</span>
          ) : (
            <ul className="space-y-0.5">
              {providers.map((p) => {
                const hit = matchAllowlist(allowlist, { address: p })
                return (
                  <li key={p} className="text-xs">
                    {hit && hit.label !== '' ? `${hit.label} · ` : ''}
                    <span className="font-mono" title={p}>
                      {shortAddress(p) ?? p}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </Stat>
        <Stat label={t("每小時簽發")}>{t("{0} 張，每個供應商 {1} 張", by.perHour, by.perProviderPerHour)}</Stat>
        <Stat label={t("單次價格上限")}>
          <Usdc value={by.maxPrice as string} />
        </Stat>
        <Stat label={t("每日最多呼叫")}>{t("{0} 次", by.maxCallsPerDay)}</Stat>
        <Stat label={t("單張憑證圈存上限")}>
          <Usdc value={by.maxCapPerCredential as string} />
        </Stat>
      </dl>
      <p className={`text-xs ${info.verified ? 'text-text-muted' : 'text-red-800'}`}>
        {info.verified ? t("政策第 {0} 版，雜湊 {1} 已核對。", info.doc.version, shortAddress(info.hash) ?? '') : t("政策雜湊與 Gateway 回報的不一致，先不要信任。")}
      </p>
    </div>
  )
}

export default function MandateItem({
  row,
  policy,
  allowlist,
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
  const limit = policy?.doc?.agent.maxCallsPerDay ?? null
  const zeroWarn = row.zeroReportPercent !== null && row.zeroReportPercent >= ZERO_REPORT_WARN_PERCENT
  const dead = row.status === 'revoked' || row.status === 'expired'
  const needsKeyRetire = dead && row.service.status !== 'RETIRED'
  const policyOpen = openPolicy || row.nextStep === 'policy'

  return (
    <li className={`space-y-3 py-4 ${dead ? 'opacity-80' : ''}`} aria-label={t("委託 {0}", shortAddress(row.mandateHash) ?? row.mandateHash)}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={statusTone(row.status)}>{statusLabel(row.status, row.pause)}</StatusBadge>
          <span className="font-mono text-xs text-text-muted" title={row.mandateHash}>
            {shortAddress(row.mandateHash)}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {row.status === 'active' && (
            <button type="button" className="btn-secondary btn-sm" onClick={onStop} disabled={busy || !canSign || !row.canStop}>
              {t("緊急停用")}
            </button>
          )}
          {(row.status === 'active' || row.status === 'paused') && row.gateway?.policy && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => onOpenPolicy(!policyOpen)} disabled={busy || !canSign}>
              {t("改政策")}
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

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        <Stat label={t("總額")}>
          <Usdc value={f.totalCap} />
        </Stat>
        <Stat label={t("已用")}>{gatewayLoading && unknown ? <span className="skeleton inline-block h-4 w-12" /> : <Usdc value={row.used} />}</Stat>
        <Stat label={t("占用中")}>{gatewayLoading && unknown ? <span className="skeleton inline-block h-4 w-12" /> : <Usdc value={row.held} />}</Stat>
        <Stat label={t("剩餘")}>{gatewayLoading && unknown ? <span className="skeleton inline-block h-4 w-12" /> : <Usdc value={row.remaining} />}</Stat>
        <Stat label={t("單張上限")}>
          <Usdc value={f.maxPerLock} />
        </Stat>
        <Stat label={t("今天呼叫")}>{limit === null ? t("{0} 次", row.todayCalls) : t("{0} / {1} 次", row.todayCalls, limit)}</Stat>
        <Stat label={t("到期")}>{when(f.expiresAt)}</Stat>
        <Stat label={t("回報 0 的占用")}>
          {row.zeroReport === null ? (
            '—'
          ) : (
            <span className={zeroWarn ? 'text-amber-800' : undefined}>
              <Usdc value={row.zeroReport} />
              {row.zeroReportPercent !== null && row.zeroReport !== '0' && <span className="ml-1 text-text-muted">{t("（{0}%）", row.zeroReportPercent)}</span>}
            </span>
          )}
        </Stat>
      </dl>
      {unknown && !gatewayLoading && <p className="text-xs text-text-muted">{t("Gateway 的額度資料暫時讀不到。")}</p>}

      <p className="text-xs text-text-muted">
        {tn("委派金鑰 {0}", <AddressText key="delegate" address={row.delegateAddress} />)}
      </p>

      {row.gateway?.policy && (policy ? <PolicySummary info={policy} allowlist={allowlist} /> : <div className="skeleton h-16 w-full" aria-busy="true" />)}
      {row.gateway?.policy === null && row.status === 'draft' && row.nextStep === 'policy' && <p className="text-sm text-ink">{t("下一步：設定政策。沒有政策不能付款。")}</p>}

      {policyOpen && canSign && !dead && (
        <MandatePolicyForm
          maxPerLock={f.maxPerLock}
          current={policy?.doc ?? null}
          allowlist={allowlist}
          busy={busy}
          disabled={!canSign}
          onSubmit={onSavePolicy}
          onCancel={row.nextStep === 'policy' ? undefined : () => onOpenPolicy(false)}
        />
      )}
    </li>
  )
}
