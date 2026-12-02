'use client'
import { t } from '@/libs/i18n'

/**
 * 推播通知（規劃 6.7）：在這個瀏覽器／裝置開啟或關閉「有新的待簽付款」的通知。
 * 推播是空內容：通知只提醒有待簽付款，不含金額、供應商或請求內容；點通知會前往待簽付款頁。
 * 每個裝置各自開啟；iOS 與 iPadOS 必須先加入主畫面，並從主畫面的圖示開啟（Safari 分頁不能收推播）。
 */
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
        <p className="text-sm text-text-secondary">
          {t("Claude 提出付款請求時，這個裝置會收到通知，點開後直接前往待簽付款頁。通知只提醒你有新的待簽付款，不含金額、供應商或請求內容；每個裝置要各自開啟。")}
        </p>

        {view.kind === 'loading' && (
          <div className="skeleton h-10 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}

        {view.kind === 'unsupported' && (
          <Notice tone="warning" title={view.needsHomeScreen ? t("請先加入主畫面") : t("這個瀏覽器不能開啟推播")}>
            <p>{describeUnsupportedReason(view.reason)}</p>
            {view.needsHomeScreen && (
              <>
                <ol className="list-decimal space-y-1 pl-5">
                  <li>{t("在 Safari 開啟這個網站，點下方的分享按鈕。")}</li>
                  <li>{t("選「加入主畫面」，再按「新增」。")}</li>
                  <li>{t("從主畫面的 Settle402 圖示開啟，回到這一頁。")}</li>
                </ol>
                <p>{t("主畫面的 App 與 Safari 的登入是分開的，要在 App 裡重新登入，並要求 iOS 16.4 以上。")}</p>
              </>
            )}
          </Notice>
        )}

        {view.kind === 'signed-out' && (
          <Notice tone="info">
            <p>{t("登入代理服務後才能開啟推播通知。")}</p>
          </Notice>
        )}

        {view.kind === 'service-disabled' && (
          <Notice tone="info" title={t("服務未啟用推播")}>
            <p>{t("這個代理服務沒有啟用 Web Push，所以不能開啟通知。需要時請聯絡營運方；待簽付款仍可在待簽付款頁查看。")}</p>
          </Notice>
        )}

        {view.kind === 'permission-denied' && (
          <Notice tone="warning" title={t("通知權限已被拒絕")}>
            <p>{t("網頁不能再次詢問。請到瀏覽器或系統的設定，允許這個網站的通知，再回到這一頁開啟。")}</p>
          </Notice>
        )}

        {view.kind === 'on' && view.serviceDisabled && (
          <Notice tone="warning" title={t("服務未啟用推播")}>
            <p>{t("這個裝置已訂閱，但代理服務目前沒有啟用推播，不會送出通知。你仍可以關閉這個裝置的訂閱。")}</p>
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
