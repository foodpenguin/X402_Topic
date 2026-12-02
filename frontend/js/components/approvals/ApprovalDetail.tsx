'use client'
import { t } from '@/libs/i18n'

/**
 * 單一待簽請求（/approvals?id=<id>，也是推播通知點進來的深層連結）。
 * 載入只是唯讀的 GET（帶這個瀏覽器的 deviceId，讓伺服器回報鎖定是不是自己的）；打開頁面不鎖定、不簽名。
 * 載入成功後交給 ApprovalWorkbench 處理；請求編號不屬於目前登入的帳戶時，伺服器一律回 404（不洩漏存在與否）。
 */
import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import ApprovalWorkbench from '@/js/components/approvals/ApprovalWorkbench'
import Notice from '@/js/components/status/Notice'
import type { ApprovalView, ApprovalsApi } from '@/libs/agent-approvals'
import { useAgentLoad } from '@/libs/hooks/useAgentService'

export default function ApprovalDetail({ id, api, owner, deviceId, sessionActive = true }: { id: string; api: ApprovalsApi; owner: string; deviceId: string; sessionActive?: boolean }) {
  const loaded = useAgentLoad<ApprovalView>(() => api.get(id, deviceId), `approval:${owner}:${id}:${deviceId}`)

  return (
    <div className="space-y-6">
      <Link href="/approvals" className="inline-flex items-center gap-1.5 text-sm text-text-secondary underline-offset-4 hover:text-ink hover:underline">
        <ArrowLeft size={14} aria-hidden />
        {t("回到待簽付款清單")}
      </Link>
      {(loaded.status === 'idle' || loaded.status === 'loading') && !loaded.data && (
        <div className="card">
          <div className="card-body" aria-busy="true">
            <div className="skeleton h-40 w-full" />
            <span className="sr-only">{t("載入中")}</span>
          </div>
        </div>
      )}
      {loaded.status === 'error' && (
        <Notice tone="error" title={t("無法載入這個請求")} action={<button type="button" className="btn-secondary btn-sm" onClick={loaded.reload}>{t("重試")}</button>}>
          <p>{loaded.error}</p>
          <p className="text-xs">{t("請求可能已被清除，或不屬於目前登入的帳戶；請求在處理完成後只會保留一段時間。")}</p>
        </Notice>
      )}
      {loaded.status === 'ready' && loaded.data && <ApprovalWorkbench key={`${owner}:${loaded.data.id}`} initial={loaded.data} owner={owner} deviceId={deviceId} api={api} sessionActive={sessionActive} />}
    </div>
  )
}
