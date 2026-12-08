'use client'
import { t } from '@/libs/i18n'

/**
 * 憑證明細裡的「Claude 代理的付款請求」：這張憑證若是代理服務的付款請求產生的，連到該請求並提供證據下載。
 * 沒有登入代理服務時不強迫登入：只說明並提供登入入口；本機已經同步過這張憑證的證據時，仍可直接下載。
 */
import type { ReactNode } from 'react'
import Link from 'next/link'
import { ClipboardCheck } from 'lucide-react'
import EvidenceButton from '@/js/components/approvals/EvidenceButton'
import { useCredentialRequest, type CredentialAgent } from '@/libs/hooks/useCredentialAgent'

export default function CredentialAgentSection({ macaroonId, agent }: { macaroonId: string; agent: CredentialAgent }) {
  const { svc, evidence, signedIn } = agent
  const localEvidence = evidence.rows.some((row) => row.macaroonId === macaroonId && row.stored)
  // 依憑證 ID 向代理服務查一次（已登入才送出），不受清單筆數限制
  const requests = useCredentialRequest(agent, macaroonId)
  const view = signedIn && requests.status === 'ready' ? requests.data ?? null : null

  let body: ReactNode
  if (signedIn) {
    if (requests.status === 'ready' && view === null && !localEvidence) return null
    if (requests.status === 'error') {
      body = (
        <p className="text-xs text-red-700">
          {requests.error}{' '}
          <button type="button" className="underline underline-offset-2" onClick={requests.reload}>
            {t("重試")}
          </button>
        </p>
      )
    } else if (requests.status !== 'ready') {
      body = <div className="skeleton h-9 w-full" aria-busy="true" />
    } else {
      body = (
        <div className="space-y-3">
          {view && (
            <Link href={`/approvals?id=${encodeURIComponent(view.id)}`} className="btn-secondary btn-sm">
              <ClipboardCheck size={14} aria-hidden />
              {t("付款請求")}
            </Link>
          )}
          <EvidenceButton view={view ?? { kind: 'settle402', status: 'DONE', macaroonId }} ev={evidence} />
        </div>
      )
    }
  } else {
    body = (
      <div className="space-y-3">
        {localEvidence && <EvidenceButton view={{ kind: 'settle402', status: 'DONE', macaroonId }} ev={evidence} />}
        <p className="text-xs text-text-secondary">
          {t("若這張憑證是 Claude 代理付的，登入代理服務可查看付款請求並下載證據。")}{' '}
          <button type="button" className="font-medium underline underline-offset-2 disabled:no-underline disabled:opacity-50" onClick={() => void svc.login()} disabled={svc.state === 'signing-in'}>
            {svc.state === 'signing-in' ? t("等待錢包簽名…") : t("登入代理服務")}
          </button>
        </p>
        {svc.error && <p className="text-xs text-red-700">{svc.error}</p>}
      </div>
    )
  }

  return (
    <section aria-label={t("Claude 代理的付款請求")}>
      <h3 className="eyebrow mb-2">{t("Claude 代理的付款請求")}</h3>
      {body}
    </section>
  )
}
