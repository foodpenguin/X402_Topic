'use client'

/**
 * 側欄「待簽付款」旁的進行中件數（只在已登入代理服務時有值）。
 *
 * 不新增輪詢：件數放在 libs/approval-count.ts 的記憶體儲存，由待簽付款頁既有的 15 秒更新寫入；
 * 在其他頁面時，只在換頁而且件數超過一分鐘沒更新（或還沒有）時補取一次請求。
 * 一次最多取 100 件；伺服器還有下一頁時，件數只是下限，徽章顯示「100+」。
 * 這個 hook 只「讀」登入狀態，不做登入、登出或結束登入（那些由各頁的 useAgentService 負責），所以可以放在全域的側欄。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import { createApprovalsClient } from '@/libs/agent-approvals'
import { agentSessionStore, usableSession, walletIsGone } from '@/libs/agent-service'
import { OPEN_PAGE_SIZE, approvalCountStore, openCountNeedsRefresh, openCountOf, visibleOpenCount, type OpenCount } from '@/libs/approval-count'
import { appConfig } from '@/libs/config'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'

export function useApprovalCount(): OpenCount | null {
  const baseUrl = appConfig.agentServiceUrl
  const pathname = usePathname() ?? ''
  const wallet = useActiveWallet()
  const stored = useSyncExternalStore(
    agentSessionStore.subscribe,
    () => agentSessionStore.get(),
    () => null
  )
  const kept = useSyncExternalStore(
    agentSessionStore.subscribe,
    () => agentSessionStore.isKeptThroughWalletLogout(),
    () => false
  )
  const entry = useSyncExternalStore(approvalCountStore.subscribe, approvalCountStore.get, () => null)

  const connectedAddress = wallet.status === 'connected' ? wallet.address : null
  const session = usableSession(stored, connectedAddress, Date.now(), walletIsGone(wallet.status), kept)
  const owner = session?.address ?? null
  const api = useMemo(() => (baseUrl ? createApprovalsClient({ baseUrl }) : null), [baseUrl])

  // 登出、換帳戶：不留著上一個帳戶的件數
  useEffect(() => {
    if (owner === null) approvalCountStore.clear()
  }, [owner])

  // 換頁時，件數沒有或太舊就補取一次；同一個擁有者同一時間只送一個請求
  const inFlight = useRef<string | null>(null)
  const currentOwner = useRef<string | null>(null)
  currentOwner.current = owner
  useEffect(() => {
    if (!api || owner === null || inFlight.current === owner) return
    if (!openCountNeedsRefresh(approvalCountStore.get(), owner, Date.now())) return
    inFlight.current = owner
    api.page({ scope: 'open', limit: OPEN_PAGE_SIZE }).then(
      (page) => {
        inFlight.current = null
        // 等待期間已登出或換了帳戶：結果丟掉
        if (currentOwner.current === owner) approvalCountStore.set(owner, openCountOf(page.views.length, page.nextCursor !== null), Date.now())
      },
      () => {
        // 取不到就不顯示徽章（待簽付款頁自己會顯示原因）；下次換頁再試
        inFlight.current = null
      }
    )
  }, [api, owner, pathname])

  return visibleOpenCount(entry, owner)
}
