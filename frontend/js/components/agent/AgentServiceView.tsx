'use client'
import { t, tn } from '@/libs/i18n'

/**
 * Claude 代理（代管模式）設定頁（規劃第 7 節）：登入代理服務（SIWE）、把代理服務加到 Claude 的說明、
 * 已連線的客戶端與撤銷、推播通知、憑證與證據（同步到瀏覽器並匯出）、瀏覽器本機的常用供應商與收款地址表。
 *
 * 「代理」一詞在兩種模式下意思不同，介面文字要區分（規劃第 7 節第 2 點）：
 *   - 代管模式（本頁）：Claude 透過連接器連到營運方的代理服務，代理沒有任何金鑰，每張憑證都由你用錢包簽名核准。
 *   - 自架模式（/agents，「代理錢包」）：你自己架一個持有金鑰的代理程式，替它入金並設定預算政策。
 * 付款核准（待簽付款）不在這一頁。
 */
import Link from 'next/link'
import AgentLoginCard, { AgentDisabledNotice } from '@/js/components/agent/AgentLoginCard'
import ClientsCard from '@/js/components/agent/ClientsCard'
import ConnectorCard from '@/js/components/agent/ConnectorCard'
import EvidenceCard from '@/js/components/agent/EvidenceCard'
import LocalListsCard from '@/js/components/agent/LocalListsCard'
import PushCard from '@/js/components/agent/PushCard'
import PageHeader from '@/js/components/PageHeader'
import Notice from '@/js/components/status/Notice'
import { appConfig } from '@/libs/config'
import { useAgentService } from '@/libs/hooks/useAgentService'

export default function AgentServiceView() {
  const svc = useAgentService()
  const signedIn = svc.state === 'signed-in' && svc.client !== null && svc.session !== null

  return (
    <>
      <PageHeader
        title={t("Claude 代理（代管模式）")}
        description={t("讓 Claude 透過連接器提出付款請求，每張憑證都由你在主控台用錢包簽名核准。代理本身沒有任何私鑰。")}
      />
      <div className="page space-y-6">
        <Notice tone="info" title={t("兩種代理模式")}>
          <p>
            {t("代管模式（這一頁）：Claude 連到營運方代管的代理服務，你在這裡授權連線、管理客戶端；每張憑證都要你用錢包簽名核准。")}
          </p>
          <p>
            {tn(
              "自架模式：你自己架設持有金鑰的代理程式，在{0}替它入金並設定預算。兩種模式的資金安全模型不同，請不要混用。",
              <Link key="self-hosted" className="underline underline-offset-4" href="/agents">
                {t("代理錢包（自架）")}
              </Link>
            )}
          </p>
        </Notice>

        {!svc.enabled || !svc.baseUrl ? (
          <AgentDisabledNotice />
        ) : (
          <>
            <AgentLoginCard svc={svc} />
            <ConnectorCard baseUrl={svc.baseUrl} />
            {signedIn && svc.client && svc.session && <ClientsCard client={svc.client} ownerKey={svc.session.address} />}
            <PushCard svc={svc} />
            <EvidenceCard svc={svc} />
            <LocalListsCard chainId={appConfig.expectedChainId} />
          </>
        )}
      </div>
    </>
  )
}
