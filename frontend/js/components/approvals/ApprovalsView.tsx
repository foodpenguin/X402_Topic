'use client'
import { t } from '@/libs/i18n'

/**
 * 待簽付款（規劃第 7 節第 5 點）：Claude 提出的付款請求，由你用自己的錢包簽名核准後交付給代管的代理服務。
 * `/approvals` 是清單，`/approvals?id=<id>` 是單筆（推播通知的深層連結）。
 *
 * 登入同「Claude 代理」頁：用錢包簽一則 SIWE 訊息換代理服務的 Bearer 權杖（只在記憶體）。
 * 沒有登入時這一頁只顯示登入卡片，登入之後留在原本的請求。
 */
import { useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import AgentLoginCard, { AgentDisabledNotice } from '@/js/components/agent/AgentLoginCard'
import ApprovalDetail from '@/js/components/approvals/ApprovalDetail'
import ApprovalList from '@/js/components/approvals/ApprovalList'
import PageHeader from '@/js/components/PageHeader'
import Notice from '@/js/components/status/Notice'
import { REQUEST_ID_RE } from '@/libs/agent-approvals'
import { useAgentService } from '@/libs/hooks/useAgentService'
import { useApprovalsApi, useDeviceId } from '@/libs/hooks/useAgentApprovals'

export default function ApprovalsView() {
  const params = useSearchParams()
  const id = (params?.get('id') ?? '').trim()
  const svc = useAgentService()
  const api = useApprovalsApi()
  const deviceId = useDeviceId()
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
        description={t("Claude 提出的付款請求在這裡等你。每一張憑證都要你用自己的錢包簽名核准；代理本身沒有任何私鑰。")}
      />
      <div className="page space-y-6">
        {!svc.enabled && <AgentDisabledNotice />}
        {svc.enabled && !signedIn && <AgentLoginCard svc={svc} />}
        {svc.enabled && !signedIn && showDetail && (
          <Notice tone="warning" title={t("登入已失效")}>
            <p>{t("處理中的簽名與憑證仍留在這一頁的記憶體裡，請不要關閉或重新整理。重新登入同一個帳戶之後，在下面按「重試」就能接續；登入成另一個帳戶，這個流程會停止。")}</p>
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
            <p>{t("網址的 id 參數不是有效的請求編號。請從待簽付款清單重新進入。")}</p>
          </Notice>
        )}
        {showDetail && api !== null && deviceId !== null && detailOwner !== null && <ApprovalDetail id={id} api={api} owner={detailOwner} deviceId={deviceId} sessionActive={signedIn} />}
        {svc.enabled && signedIn && ready && id === '' && svc.session && api !== null && <ApprovalList api={api} ownerKey={svc.session.address} />}
      </div>
    </>
  )
}
