'use client'

/**
 * 待簽清單（進行中的請求）：第一頁取 100 筆，還有更多時由使用者按「載入更多」逐頁往後取。
 *
 * 第一頁由 useAgentLoad 載入並可定期更新；後面的頁面存在這個 hook 裡。游標是位置，第一頁更新後，
 * 新舊頁面之間可能漏掉請求，所以：已載入更多頁面時暫停自動更新，手動重新整理會從第一頁重來。
 * 件數交給側欄徽章：還有下一頁時只是下限（徽章顯示 100+）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApprovalPage, ApprovalView, ApprovalsApi } from '@/libs/agent-approvals'
import { AgentServiceError, describeAgentServiceError } from '@/libs/agent-service'
import { OPEN_PAGE_SIZE, openCountOf, type OpenCount } from '@/libs/approval-count'
import { useAgentLoad } from '@/libs/hooks/useAgentService'
import { flowErrorMessage } from '@/libs/onchain'

export interface OpenApprovals {
  status: 'idle' | 'loading' | 'ready' | 'error'
  rows: ApprovalView[]
  error: string | null
  /** 載入更多失敗的原因（已載入的清單保留） */
  moreError: string | null
  hasMore: boolean
  loadingMore: boolean
  /** 已經載入過第一頁以外的頁面 */
  extended: boolean
  /** 目前載入的件數；還沒有資料時是 null */
  open: OpenCount | null
  loadMore: () => void
  /** 從第一頁重新載入（丟掉後面的頁面） */
  reload: () => void
  /** 定期更新用：已載入更多頁面時不動作 */
  refresh: () => void
}

interface MorePages {
  owner: string
  views: ApprovalView[]
  cursor: string | null
}

export function useOpenApprovals(api: ApprovalsApi, ownerKey: string): OpenApprovals {
  const first = useAgentLoad<ApprovalPage>(() => api.page({ scope: 'open', limit: OPEN_PAGE_SIZE }), `approvals:${ownerKey}:open`)
  const { reload: reloadFirst } = first
  const [more, setMore] = useState<MorePages | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  // 重新載入或換擁有者就換一個世代，較早送出的請求回來時丟掉
  const generation = useRef(0)

  const mine = more !== null && more.owner === ownerKey ? more : null

  // 換擁有者：後面的頁面屬於上一個帳戶，不留著
  useEffect(() => {
    generation.current += 1
    setMore(null)
    setLoadingMore(false)
    setMoreError(null)
  }, [ownerKey])

  const reload = useCallback(() => {
    generation.current += 1
    setMore(null)
    setLoadingMore(false)
    setMoreError(null)
    reloadFirst()
  }, [reloadFirst])

  const extended = mine !== null
  // 載入更多進行中也不更新：第一頁換了之後，晚到的下一頁會接在新的第一頁後面（重複或漏列）
  const refresh = useCallback(() => {
    if (!extended && !loadingMore) reloadFirst()
  }, [extended, loadingMore, reloadFirst])

  const cursor = mine ? mine.cursor : first.status === 'ready' ? first.data.nextCursor : null

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore) return
    const gen = generation.current
    setLoadingMore(true)
    setMoreError(null)
    api.page({ scope: 'open', limit: OPEN_PAGE_SIZE, before: cursor }).then(
      (page) => {
        if (gen !== generation.current) return
        setMore((prev) => ({ owner: ownerKey, views: [...(prev && prev.owner === ownerKey ? prev.views : []), ...page.views], cursor: page.nextCursor }))
        setLoadingMore(false)
      },
      (e: unknown) => {
        if (gen !== generation.current) return
        setMoreError(e instanceof AgentServiceError ? describeAgentServiceError(e) : flowErrorMessage(e))
        setLoadingMore(false)
      }
    )
  }, [api, cursor, loadingMore, ownerKey])

  const firstViews = first.data?.views ?? []
  // 依 id 去重：分頁之間若有請求移動位置，同一筆不會出現兩次（React key 也不會重複）
  const rows = mine ? dedupeById([...firstViews, ...mine.views]) : firstViews
  const ready = first.status === 'ready'
  return {
    status: first.status,
    rows,
    error: first.error,
    moreError,
    hasMore: cursor !== null,
    loadingMore,
    extended,
    open: ready ? openCountOf(rows.length, cursor !== null) : null,
    loadMore,
    reload,
    refresh,
  }
}

function dedupeById(views: ApprovalView[]): ApprovalView[] {
  const seen = new Set<string>()
  return views.filter((v) => (seen.has(v.id) ? false : (seen.add(v.id), true)))
}
