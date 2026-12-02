'use client'
import { t } from '@/libs/i18n'

/** 推播通知（規劃 6.7）：在這個裝置開啟或關閉「有新的待簽付款」通知（空內容，點開前往待簽付款頁）。 */
import { Bell, BellOff } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { StatusBadge } from '@/js/components/ui/primitives'
import { describeUnsupportedReason, permissionLabel } from '@/libs/agent-push-ui'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'
import { useAgentPush } from '@/libs/hooks/useAgentPush'

export default function PushCard({ svc }: { svc: AgentServiceState }) {
  const push = useAgentPush(svc)
  const { view } = push

  return (
    <section className="card" aria-labelledby="agent-push">
      <div className="card-header">
        <h2 id="agent-push" className="card-title">
          {t("推播通知")}
        </h2>
        {view.kind === 'on' && <StatusBadge tone="success">{t("已開啟")}</StatusBadge>}
        {view.kind === 'off' && <StatusBadge tone="neutral">{t("未開啟")}</StatusBadge>}
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">{t("有新的待簽付款時通知這個裝置。")}</p>

        {view.kind === 'loading' && (
          <div className="skeleton h-10 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}

        {view.kind === 'unsupported' && (
          <Notice tone="warning" title={view.needsHomeScreen ? t("請先加入主畫面") : t("這個瀏覽器不能開啟推播")}>
            <p>{describeUnsupportedReason(view.reason)}</p>
          </Notice>
        )}

        {view.kind === 'signed-out' && (
          <Notice tone="info">
            <p>{t("登入代理服務後才能開啟推播通知。")}</p>
          </Notice>
        )}

        {view.kind === 'service-disabled' && (
          <Notice tone="info" title={t("服務未啟用推播")}>
            <p>{t("代理服務沒有啟用推播。")}</p>
          </Notice>
        )}

        {view.kind === 'permission-denied' && (
          <Notice tone="warning" title={t("通知權限已被拒絕")}>
            <p>{t("請到瀏覽器設定允許這個網站的通知。")}</p>
          </Notice>
        )}

        {view.kind === 'on' && view.serviceDisabled && (
          <Notice tone="warning" title={t("服務未啟用推播")}>
            <p>{t("代理服務沒有啟用推播，不會送出通知。")}</p>
          </Notice>
        )}

        {push.error && (
          <Notice tone="error" title={t("沒有完成")}>
            <p>{push.error}</p>
          </Notice>
        )}
        {push.notice && !push.error && (
          <Notice tone="info">
            <p>{push.notice}</p>
          </Notice>
        )}

        {(view.kind === 'off' || view.kind === 'on' || view.kind === 'permission-denied' || view.kind === 'service-disabled') && push.state && (
          <p className="text-xs text-text-muted">{t("通知權限：{0}", permissionLabel(push.state.permission))}</p>
        )}

        <div className="flex flex-wrap gap-3">
          {view.kind === 'off' && (
            <button type="button" className="btn-primary btn-sm" onClick={push.enable} disabled={push.busy !== null} aria-busy={push.busy === 'enable' ? 'true' : undefined}>
              <Bell size={14} aria-hidden />
              {push.busy === 'enable' ? t("處理中…") : t("開啟通知")}
            </button>
          )}
          {view.kind === 'on' && (
            <button type="button" className="btn-secondary btn-sm" onClick={push.disable} disabled={push.busy !== null} aria-busy={push.busy === 'disable' ? 'true' : undefined}>
              <BellOff size={14} aria-hidden />
              {push.busy === 'disable' ? t("處理中…") : t("停用通知")}
            </button>
          )}
        </div>
      </div>
    </section>
  )
}
