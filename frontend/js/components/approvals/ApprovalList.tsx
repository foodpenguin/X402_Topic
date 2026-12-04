'use client'
import { t } from '@/libs/i18n'

/**
 * 代簽付款清單：只列進行中（Claude 提出、等你用錢包簽名核准）的請求。只讀：打開清單不鎖定任何請求，點進去（/approvals?id=）才處理。
 * 頁面在前景時每 15 秒更新一次，並把件數交給側欄的徽章（libs/approval-count.ts）。
 * 一次取 100 件；還有更多時顯示「載入更多」，件數只是下限（徽章 100+）。
 * 已結束的請求不在這裡：被拒絕、過期或沒有憑證的在「支付憑證」頁的「其他付款請求」，有憑證的在該憑證的明細；
 * 單筆網址 /approvals?id= 對任何狀態都能開。
 */
import Link from 'next/link'
import { useEffect } from 'react'
import AllowlistBadge from '@/js/components/approvals/AllowlistBadge'
import { ChevronRight, Inbox } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { EmptyState, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { matchAllowlist, type AllowlistEntry } from '@/libs/agent-allowlist'
import { type ApprovalView, type ApprovalsApi } from '@/libs/agent-approvals'
import { secondsRemaining, statusLabel } from '@/libs/agent-approval-flow'
import { approvalCountStore } from '@/libs/approval-count'
import type { Tone } from '@/libs/credentials'
import { formatDateTime } from '@/libs/format'
import { useAllowlistEntries } from '@/libs/hooks/useAgentAllowlist'
import { useOpenApprovals } from '@/libs/hooks/useOpenApprovals'
import { useNowSec } from '@/libs/hooks/useNow'

const REFRESH_MS = 15_000

export function statusTone(status: ApprovalView['status']): Tone {
  switch (status) {
    case 'PENDING':
      return 'warning'
    case 'DEVICE_LOCKED':
    case 'PREPARED':
    case 'CREDENTIAL_ISSUED':
    case 'EXECUTING':
      return 'info'
    case 'DONE':
      return 'success'
    case 'FAILED':
      return 'danger'
    case 'UNKNOWN':
      return 'warning'
    default:
      return 'neutral'
  }
}

export function kindLabel(kind: ApprovalView['kind']): string {
  return kind === 'exact' ? t("exact（錢包直接付款）") : t("settle402-batch（Vault 圈存）")
}

/** 倒數：mm:ss（超過一小時顯示 h:mm:ss） */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`
}

/**
 * 清單上的白名單徽章只是提示：exact 以收款地址或目標主機比對；settle402 只以供應商地址比對
 * （清單沒有讀鏈，代理服務轉述的端點不可信）。是否免確認以處理畫面讀鏈後的結果為準。
 */
function Row({ view, nowSec, allowlist }: { view: ApprovalView; nowSec: number; allowlist: readonly AllowlistEntry[] }) {
  const allowlisted = matchAllowlist(allowlist, view.kind === 'exact' ? { address: view.payTo, endpointUrl: view.endpointUrl } : { address: view.provider })
  const left = secondsRemaining(view, nowSec * 1000)
  return (
    <li>
      <Link
        href={`/approvals?id=${encodeURIComponent(view.id)}`}
        className="flex items-start gap-3 px-5 py-4 transition-colors hover:bg-surface-muted focus-visible:bg-surface-muted"
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={statusTone(view.status)}>{statusLabel(view.status)}</StatusBadge>
            <span className="text-xs text-text-muted">{kindLabel(view.kind)}</span>
            {view.strict && <span className="text-xs text-text-muted">{t("嚴格（只試一次）")}</span>}
            {allowlisted && <AllowlistBadge entry={allowlisted} />}
          </div>
          {/* 主機與路徑是外部文字：只當資料顯示，不做成連結 */}
          <p className="break-all text-sm font-medium text-ink">
            {view.endpointHost || view.endpointUrl}
            <span className="ml-2 font-mono text-xs font-normal text-text-muted">
              {view.method} {view.path}
            </span>
          </p>
          <p className="text-sm text-text-secondary">
            {t("單次價格")} <Usdc value={view.pricePerCall} />
            {view.kind === 'settle402' && !view.strict && (
              <>
                {' · '}
                {t("圈存上限（建議）")} <Usdc value={view.suggestedCap} />
              </>
            )}
          </p>
          <p className="text-xs text-text-muted">
            {t("提出時間 {0}", formatDateTime(new Date(view.createdAtMs)) ?? '—')}
            {' · '}
            <span className={left <= 60 ? 'font-semibold text-red-700' : ''}>{left > 0 ? t("{0} 後到期", formatCountdown(left)) : t("已到期")}</span>
          </p>
        </div>
        <ChevronRight size={18} className="mt-1 shrink-0 text-text-muted" aria-hidden />
      </Link>
    </li>
  )
}

export default function ApprovalList({ api, ownerKey }: { api: ApprovalsApi; ownerKey: string }) {
  const list = useOpenApprovals(api, ownerKey)
  const nowSec = useNowSec(1_000)
  const { reload, refresh, open } = list
  const allowlist = useAllowlistEntries(ownerKey)

  // 頁面在前景時定期更新（新的請求出現、別的裝置處理完）；已載入更多頁面時不自動更新，避免漏掉請求
  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') refresh()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const rows = list.rows
  // 側欄徽章的件數：每次載入成功就更新（到期的請求伺服器已不列入）；還有更多時是下限
  const openCount = open?.count ?? null
  const openAtLeast = open?.atLeast ?? false
  useEffect(() => {
    if (openCount !== null) approvalCountStore.set(ownerKey, { count: openCount, atLeast: openAtLeast }, Date.now())
  }, [openCount, openAtLeast, ownerKey])

  return (
    <section className="card" aria-labelledby="approvals-list">
      <div className="card-header">
        <h2 id="approvals-list" className="card-title">
          {t("等你處理的請求")}
        </h2>
        <div className="flex items-center gap-3">
          <Link href="/credentials?role=exact" className="link text-xs">
            {t("已結束且沒有憑證的請求在支付憑證")}
          </Link>
          <button type="button" className="btn-ghost btn-sm" onClick={reload} disabled={list.status === 'loading'}>
            {t("重新整理")}
          </button>
        </div>
      </div>
      {list.status === 'error' && (
        <div className="card-body">
          <Notice tone="error" title={t("無法載入待簽請求")} action={<button type="button" className="btn-secondary btn-sm" onClick={reload}>{t("重試")}</button>}>
            <p>{list.error}</p>
          </Notice>
        </div>
      )}
      {(list.status === 'idle' || list.status === 'loading') && rows.length === 0 && (
        <div className="card-body" aria-busy="true">
          <div className="skeleton h-20 w-full" />
          <span className="sr-only">{t("載入中")}</span>
        </div>
      )}
      {list.status === 'ready' && rows.length === 0 && (
        <EmptyState icon={<Inbox size={18} />} title={t("目前沒有等你處理的請求")}>
          {t("Claude 發出的請求會出現在這裡。")}
        </EmptyState>
      )}
      {rows.length > 0 && (
        <ul className="divide-y-2 divide-dashed divide-line">
          {rows.map((view) => (
            <Row key={view.id} view={view} nowSec={nowSec} allowlist={allowlist} />
          ))}
        </ul>
      )}
      {list.status === 'ready' && list.hasMore && (
        <div className="card-body flex flex-wrap items-center gap-3 border-t-2 border-dashed border-line">
          <button type="button" className="btn-secondary btn-sm" onClick={list.loadMore} disabled={list.loadingMore}>
            {list.loadingMore ? t("載入中") : t("載入更多")}
          </button>
          {list.moreError && <span className="text-xs text-red-700">{list.moreError}</span>}
        </div>
      )}
    </section>
  )
}
