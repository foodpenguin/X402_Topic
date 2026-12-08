'use client'
import { t } from '@/libs/i18n'

/**
 * 「其他付款請求」：代理服務裡已結束、沒有 Gateway 憑證的請求，也就是 exact 付款（錢包直接轉給收款方），
 * 以及沒有綁定憑證的 settle402（被拒絕、過期，或在簽發憑證前就失敗）。有憑證的請求看憑證表與憑證明細。
 * 紀錄在代理服務，不在 Gateway，所以要登入代理服務才看得到；點一列到 /approvals?id= 看單筆與證據。
 * 逐頁載入（每頁 50 筆請求，前端篩出符合的），不輪詢。
 */
import Link from 'next/link'
import { ChevronRight, Inbox } from 'lucide-react'
import AgentLoginCard from '@/js/components/agent/AgentLoginCard'
import { kindLabel, statusTone } from '@/js/components/approvals/ApprovalList'
import Notice from '@/js/components/status/Notice'
import { EmptyState, StatusBadge, TxHashLink, Usdc } from '@/js/components/ui/primitives'
import { statusLabel } from '@/libs/agent-approval-flow'
import { formatDateTime, shortAddress } from '@/libs/format'
import { useOtherRequestPages, type CredentialAgent } from '@/libs/hooks/useCredentialAgent'

export default function OtherRequests({ agent, explorer }: { agent: CredentialAgent; explorer: string | null }) {
  const { svc, signedIn } = agent
  const requests = useOtherRequestPages(agent)
  const rows = requests.rows
  const hasExact = rows.some((row) => row.kind === 'exact')

  return (
    <>
      <section className="card overflow-hidden" aria-labelledby="other-requests">
        <div className="card-header flex-wrap">
          <div className="min-w-0">
            <h2 id="other-requests" className="card-title">
              {t("其他付款請求")}
            </h2>
            <p className="mt-0.5 text-xs text-text-muted">{t("已結束、沒有憑證的請求：被拒絕、過期或簽發憑證前失敗的 settle402，以及 exact 付款。")}</p>
            {hasExact && <p className="mt-0.5 text-xs text-text-muted">{t("exact 付款直接從錢包轉給收款方，不經 Vault，沒有 Exit 與爭議保障。")}</p>}
          </div>
          {signedIn && (
            <button type="button" className="btn-ghost btn-sm" onClick={requests.reload} disabled={requests.status === 'loading'}>
              {t("重新整理")}
            </button>
          )}
        </div>

        {!signedIn && (
          <div className="card-body">
            <Notice tone="info">
              <p>{t("這些紀錄在代理服務，登入後才能查看。")}</p>
            </Notice>
          </div>
        )}
        {signedIn && requests.status === 'error' && (
          <div className="card-body">
            <Notice tone="error" title={t("無法載入付款紀錄")} action={<button type="button" className="btn-secondary btn-sm" onClick={requests.reload}>{t("重試")}</button>}>
              <p>{requests.error}</p>
            </Notice>
          </div>
        )}
        {signedIn && requests.status !== 'ready' && requests.status !== 'error' && (
          <div className="card-body" aria-busy="true">
            <div className="skeleton h-20 w-full" />
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}
        {signedIn && requests.status === 'ready' && rows.length === 0 && !requests.hasMore && (
          <EmptyState icon={<Inbox size={18} />} title={t("還沒有其他已結束的付款請求")}>
            {t("被拒絕、過期或沒有簽出憑證的請求，以及 exact 付款，會出現在這裡。")}
          </EmptyState>
        )}
        {rows.length > 0 && (
          <ul className="divide-y-2 divide-dashed divide-line">
            {rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4 transition-colors hover:bg-surface-muted">
                <Link href={`/approvals?id=${encodeURIComponent(row.id)}`} className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <StatusBadge tone={statusTone(row.status)}>{statusLabel(row.status)}</StatusBadge>
                      <span className="text-xs text-text-muted">{kindLabel(row.kind)}</span>
                    </span>
                    <span className="block text-sm font-medium text-ink">
                      {row.kind === 'exact' ? t("付給") : t("供應商")} <span className="font-mono">{row.payee ? shortAddress(row.payee) : '—'}</span>
                    </span>
                    <span className="block text-xs text-text-muted">{formatDateTime(new Date(row.atMs)) ?? '—'}</span>
                  </span>
                  <span className="text-sm font-medium text-ink">
                    {row.kind === 'settle402' && <span className="mr-1 text-xs font-normal text-text-muted">{t("單次價格")}</span>}
                    <Usdc value={row.amount} />
                  </span>
                  <ChevronRight size={18} className="shrink-0 text-text-muted" aria-hidden />
                </Link>
                {row.kind === 'exact' && (
                  <span className="text-xs">
                    <TxHashLink hash={row.transaction} explorer={explorer} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {signedIn && requests.status === 'ready' && requests.hasMore && (
          <div className="card-body flex flex-wrap items-center gap-3 border-t-2 border-dashed border-line">
            <button type="button" className="btn-secondary btn-sm" onClick={requests.loadMore} disabled={requests.loadingMore}>
              {requests.loadingMore ? t("載入中") : t("載入更早的紀錄")}
            </button>
            {rows.length === 0 && <span className="text-xs text-text-muted">{t("最近的請求裡沒有符合的紀錄。")}</span>}
            {requests.error && <span className="text-xs text-red-700">{requests.error}</span>}
          </div>
        )}
      </section>
      {!signedIn && <AgentLoginCard svc={svc} />}
    </>
  )
}
