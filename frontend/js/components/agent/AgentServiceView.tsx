'use client'
import { t } from '@/libs/i18n'

/**
 * Claude 代理設定頁：登入代理服務（SIWE）、連接器網址、白名單、支出委託（自主付款額度）、已連線的客戶端與撤銷、推播通知。
 * 付款核准與憑證證據在待簽付款頁（/approvals）。
 */
import AgentLoginCard, { AgentDisabledNotice } from '@/js/components/agent/AgentLoginCard'
import AllowlistCard from '@/js/components/agent/AllowlistCard'
import ClientsCard from '@/js/components/agent/ClientsCard'
import ConnectorCard from '@/js/components/agent/ConnectorCard'
import MandateCard from '@/js/components/agent/MandateCard'
import PushCard from '@/js/components/agent/PushCard'
import PageHeader from '@/js/components/PageHeader'
import { useAgentService } from '@/libs/hooks/useAgentService'

export default function AgentServiceView() {
  const svc = useAgentService()
  const signedIn = svc.state === 'signed-in' && svc.client !== null && svc.session !== null

  return (
    <>
      <PageHeader title={t("Claude 代理")} description={t("把 Claude 連到你的帳戶，並設定白名單與自主付款額度。付款請求在「待簽付款」核准。")} help="/docs/guide#claude" />
      <div className="page space-y-6">
        {!svc.enabled || !svc.baseUrl ? (
          <AgentDisabledNotice />
        ) : (
          <>
            <AgentLoginCard svc={svc} />
            <ConnectorCard baseUrl={svc.baseUrl} />
            {signedIn && svc.client && svc.session && <AllowlistCard client={svc.client} ownerKey={svc.session.address} />}
            {signedIn && svc.client && svc.session && <MandateCard svc={svc} />}
            {signedIn && svc.client && svc.session && <ClientsCard client={svc.client} ownerKey={svc.session.address} />}
            <PushCard svc={svc} />
          </>
        )}
      </div>
    </>
  )
}
