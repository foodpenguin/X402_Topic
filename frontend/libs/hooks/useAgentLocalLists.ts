'use client'

/**
 * 瀏覽器本機的常用供應商與「主機 → 收款地址」表（libs/agent-local-lists.ts）。
 * 存在 localStorage，依鏈分開；localStorage 不能用時頁面照常顯示，只是不記得（available=false）。
 * 付款核准頁之後用同一個 hook 取得清單做收款方核對。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { browserStorage, EMPTY_LISTS, listsStorageKey, readLists, writeLists, type AgentLocalLists } from '@/libs/agent-local-lists'

export interface AgentLocalListsState {
  lists: AgentLocalLists
  /** 已讀過這條鏈的清單（載入前不要顯示「還沒有項目」） */
  loaded: boolean
  /** localStorage 可用；false 時清單只在這個分頁的記憶體中，重新整理後不會記得 */
  available: boolean
  /** 以目前的清單算出新的清單並保存；傳回新的清單 */
  apply: (change: (lists: AgentLocalLists) => AgentLocalLists) => AgentLocalLists
}

export function useAgentLocalLists(chainId: number | null): AgentLocalListsState {
  const [lists, setLists] = useState<AgentLocalLists>(EMPTY_LISTS)
  const [loaded, setLoaded] = useState(false)
  const [available, setAvailable] = useState(true)
  const latest = useRef<AgentLocalLists>(EMPTY_LISTS)
  const chainRef = useRef<number | null>(chainId)
  chainRef.current = chainId

  useEffect(() => {
    if (chainId === null) {
      latest.current = EMPTY_LISTS
      setLists(EMPTY_LISTS)
      setLoaded(false)
      return
    }
    const read = () => {
      const r = readLists(browserStorage(), chainId)
      latest.current = r.lists
      setLists(r.lists)
      setAvailable(r.available)
      setLoaded(true)
    }
    read()
    // 另一個分頁改了清單
    const key = listsStorageKey(chainId)
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) read()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [chainId])

  const apply = useCallback((change: (current: AgentLocalLists) => AgentLocalLists) => {
    const next = change(latest.current)
    latest.current = next
    setLists(next)
    if (chainRef.current !== null) setAvailable(writeLists(browserStorage(), chainRef.current, next))
    return next
  }, [])

  return { lists, loaded, available, apply }
}
