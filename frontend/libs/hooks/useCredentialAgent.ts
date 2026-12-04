'use client'

/**
 * 支付憑證頁與代理服務（Claude 的付款請求）的連接：登入狀態、本機證據，以及查詢請求的客戶端。
 * 只在代理服務有啟用（NEXT_PUBLIC_AGENT_SERVICE_URL）時使用；沒有登入時不送出任何請求。
 * 請求不一次全取：憑證明細依憑證 ID 查（useCredentialRequest），「其他付款請求」分頁逐頁載入（useOtherRequestPages），都不輪詢。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createApprovalsClient, type ApprovalView, type ApprovalsApi } from '@/libs/agent-approvals'
import { otherRequests, requestForCredential, type OtherRequestRow } from '@/libs/credential-requests'
import { describeAgentServiceError, AgentServiceError } from '@/libs/agent-service'
import { flowErrorMessage } from '@/libs/onchain'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useAgentEvidence, type AgentEvidenceState } from '@/libs/hooks/useAgentEvidence'
import { useAgentLoad, useAgentService, type AgentLoadState, type AgentServiceState } from '@/libs/hooks/useAgentService'

export interface CredentialAgent {
  svc: AgentServiceState
  evidence: AgentEvidenceState
  signedIn: boolean
  /** 已登入時才有值 */
  api: ApprovalsApi | null
  /** 登入的擁有者（換帳戶時讓查詢結果失效） */
  owner: string
}

export function useCredentialAgent(): CredentialAgent {
  const svc = useAgentService()
  const wallet = useActiveWallet()
  const evidence = useAgentEvidence(svc, wallet.status === 'connected' ? wallet.address : null)
  const client = useMemo(() => (svc.baseUrl ? createApprovalsClient({ baseUrl: svc.baseUrl }) : null), [svc.baseUrl])
  const signedIn = svc.state === 'signed-in' && svc.session !== null
  const owner = svc.session?.address ?? ''
  return { svc, evidence, signedIn, api: signedIn ? client : null, owner }
}

/** 這張憑證是由哪一個付款請求產生的（依憑證 ID 向代理服務查一次；已結束的也查得到） */
export function useCredentialRequest(agent: CredentialAgent, macaroonId: string): AgentLoadState<ApprovalView | null> & { reload: () => void } {
  const { api, owner } = agent
  return useAgentLoad<ApprovalView | null>(
    api ? async () => requestForCredential((await api.page({ scope: 'all', macaroonId, limit: 10 })).views, macaroonId) : null,
    `credential-request:${owner}:${macaroonId.toLowerCase()}`
  )
}

/** 「其他付款請求」分頁一次載入的請求數（伺服器上限 100）；符合條件的由前端篩選，所以一頁裡的列數可能少於這個數 */
const OTHER_PAGE_SIZE = 50

export interface OtherRequestPages {
  status: 'idle' | 'loading' | 'ready' | 'error'
  rows: OtherRequestRow[]
  error: string | null
  /** 還有更舊的請求可以載入 */
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  reload: () => void
}

/** 已結束、沒有 Gateway 憑證的請求（exact，或沒有憑證的 settle402），逐頁載入（沒有輪詢）；換擁有者或登出時清空 */
export function useOtherRequestPages(agent: CredentialAgent): OtherRequestPages {
  const { api, owner } = agent
  const [views, setViews] = useState<ApprovalView[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [status, setStatus] = useState<OtherRequestPages['status']>('idle')
  const [error, setError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  // 每次重新載入或換擁有者都換一個世代，較早送出的請求回來時直接丟掉
  const generation = useRef(0)

  const fetchPage = useCallback(
    (before: string | null, append: boolean) => {
      if (!api) return
      const gen = generation.current
      if (append) setLoadingMore(true)
      else setStatus('loading')
      api.page({ scope: 'all', limit: OTHER_PAGE_SIZE, before }).then(
        (page) => {
          if (gen !== generation.current) return
          setViews((prev) => (append ? [...prev, ...page.views] : page.views))
          setCursor(page.nextCursor)
          setStatus('ready')
          setError(null)
          setLoadingMore(false)
        },
        (e: unknown) => {
          if (gen !== generation.current) return
          const message = e instanceof AgentServiceError ? describeAgentServiceError(e) : flowErrorMessage(e)
          setLoadingMore(false)
          if (append) setError(message)
          else {
            setStatus('error')
            setError(message)
          }
        }
      )
    },
    [api]
  )

  const reload = useCallback(() => {
    generation.current += 1
    setViews([])
    setCursor(null)
    setError(null)
    setLoadingMore(false)
    if (api) fetchPage(null, false)
    else setStatus('idle')
  }, [api, fetchPage])

  useEffect(() => {
    reload()
  }, [reload, owner])

  const loadMore = useCallback(() => {
    if (cursor && !loadingMore) fetchPage(cursor, true)
  }, [cursor, loadingMore, fetchPage])

  const rows = useMemo(() => otherRequests(views), [views])
  return { status, rows, error, hasMore: cursor !== null, loadingMore, loadMore, reload }
}
