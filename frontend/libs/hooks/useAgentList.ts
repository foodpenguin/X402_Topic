'use client'

/**
 * 代理清單（只存在這個瀏覽器的 localStorage，以部署為範圍；libs/agents.ts）。
 * localStorage 不能用時頁面照常顯示，只是不記得（available=false）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { agentsStorageKey, browserStorage, readAgents, writeAgents, type AgentEntry } from '@/libs/agents'
import type { DeploymentScope } from '@/libs/query-keys'

export interface AgentListState {
  agents: AgentEntry[]
  /** 已讀過這個部署的清單（載入前不要顯示「還沒有代理」） */
  loaded: boolean
  /** localStorage 可用；false 時清單只在這個分頁的記憶體中，重新整理後不會記得 */
  available: boolean
  /** 以目前的清單算出新的清單並保存；傳回新的清單 */
  apply: (change: (list: AgentEntry[]) => AgentEntry[]) => AgentEntry[]
}

export function useAgentList(scope: DeploymentScope | null): AgentListState {
  const [agents, setAgents] = useState<AgentEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [available, setAvailable] = useState(true)
  const latest = useRef<AgentEntry[]>([])
  const scopeRef = useRef<DeploymentScope | null>(scope)
  scopeRef.current = scope
  const chainId = scope?.chainId ?? null
  const vault = scope?.vault.toLowerCase() ?? null

  useEffect(() => {
    const current = scopeRef.current
    if (!current) {
      latest.current = []
      setAgents([])
      setLoaded(false)
      return
    }
    const read = () => {
      const r = readAgents(browserStorage(), current)
      latest.current = r.agents
      setAgents(r.agents)
      setAvailable(r.available)
      setLoaded(true)
    }
    read()
    // 另一個分頁改了清單
    const key = agentsStorageKey(current)
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) read()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [chainId, vault])

  const apply = useCallback((change: (list: AgentEntry[]) => AgentEntry[]) => {
    const next = change(latest.current)
    latest.current = next
    setAgents(next)
    const current = scopeRef.current
    if (current) setAvailable(writeAgents(browserStorage(), current, next))
    return next
  }, [])

  return { agents, loaded, available, apply }
}
