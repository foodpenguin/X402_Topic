'use client'
import { t } from '@/libs/i18n'

/**
 * 代簽付款：Claude 提出的付款請求，由你用自己的錢包簽名核准。
 * `/approvals` 只列進行中的請求；`/approvals?id=<id>` 是單筆，任何狀態都能開（推播通知與支付憑證會連過來）。
 * 已結束請求的歷史在「支付憑證」頁。
 * 登入同「Claude 代理」頁（錢包簽 SIWE 換 Bearer 權杖，只在記憶體）。
 * 登入後，已結束請求的證據在背景同步到這個瀏覽器（useAgentEvidence），單筆頁上有「下載證據」。
 */
import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import AgentLoginCard, { AgentDisabledNotice } from '@/js/components/agent/AgentLoginCard'
import ApprovalDetail from '@/js/components/approvals/ApprovalDetail'
import ApprovalList from '@/js/components/approvals/ApprovalList'
import PageHeader from '@/js/components/PageHeader'
import Notice from '@/js/components/status/Notice'
import { REQUEST_ID_RE } from '@/libs/agent-approvals'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useAgentEvidence } from '@/libs/hooks/useAgentEvidence'
import { useAgentService } from '@/libs/hooks/useAgentService'
import { useApprovalsApi, useDeviceId } from '@/libs/hooks/useAgentApprovals'

export default function ApprovalsView() {
  const params = useSearchParams()
  const id = (params?.get('id') ?? '').trim()
  const svc = useAgentService()
  const api = useApprovalsApi()
  const deviceId = useDeviceId()
  const wallet = useActiveWallet()
  // 證據的背景同步：登入後自動把證據抄一份到瀏覽器（只增不刪）；沒有登入也能下載之前已存下的
  const evidence = useAgentEvidence(svc, wallet.status === 'connected' ? wallet.address : null)
  const signedIn = svc.state === 'signed-in' && svc.session !== null
  // 最近一次登入的擁有者。登入中途失效（401、到期、錢包換帳戶）時，單筆請求的處理畫面與進行中的流程（簽名、憑證都只在記憶體）
  // 要留著，登入卡片疊在上面；重新登入同一個帳戶後按「重試」就能接續。重新登入成另一個帳戶：擁有者不同，處理畫面會換掉（舊流程停止）。
  const lastOwner = useRef<{ address: string; id: string } | null>(null)
  if (signedIn && svc.session) lastOwner.current = { address: svc.session.address, id }
  const validId = id !== '' && REQUEST_ID_RE.test(id)
  const retained = lastOwner.current !== null && lastOwner.current.id === id ? lastOwner.current.address : null
  const detailOwner = signedIn && svc.session ? svc.session.address : validId ? retained : null
  const ready = api !== null && deviceId !== null
  // 單筆處理畫面放在固定的位置：登入失效、重新登入前後同一個元件實例，進行中的流程不會被卸載
  const showDetail = svc.enabled && validId && ready && detailOwner !== null

  return (
    <>
      <PageHeader
        title={t("待簽付款")}
        description={t("Claude 提出的付款請求在這裡逐筆核對；你用錢包簽名核准，才會付款。")}
        help="/docs/guide#approvals"
      />
      <div className="page space-y-6">
        {!svc.enabled && <AgentDisabledNotice />}
        {svc.enabled && !signedIn && <AgentLoginCard svc={svc} />}
        {svc.enabled && !signedIn && showDetail && (
          <Notice tone="warning" title={t("登入已失效")}>
            <p>{t("請不要關閉這一頁。重新登入同一個帳戶後按「重試」。")}</p>
          </Notice>
        )}
        {svc.enabled && signedIn && !ready && (
          <div className="card">
            <div className="card-body" aria-busy="true">
              <div className="skeleton h-24 w-full" />
              <span className="sr-only">{t("載入中")}</span>
            </div>
          </div>
        )}
        {svc.enabled && signedIn && ready && id !== '' && !validId && (
          <Notice tone="error" title={t("請求的連結不正確")}>
            <p>{t("請從清單重新進入。")}</p>
          </Notice>
        )}
        {showDetail && api !== null && deviceId !== null && detailOwner !== null && <ApprovalDetail id={id} api={api} owner={detailOwner} deviceId={deviceId} sessionActive={signedIn} evidence={evidence} />}
        {svc.enabled && signedIn && ready && id === '' && svc.session && api !== null && <ApprovalList api={api} ownerKey={svc.session.address} />}
      </div>
    </>
  )
}
