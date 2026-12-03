'use client'

/**
 * 白名單的讀取（Claude 代理頁的卡片與待簽付款頁共用）。
 * 登入代理服務之後才載入；載入中或失敗時給空陣列，付款核准照常要求確認（白名單只會減少確認，不會增加權限）。
 */
import { useMemo } from 'react'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import { createAgentServiceClient } from '@/libs/agent-service'
import { appConfig } from '@/libs/config'
import { useAgentLoad } from '@/libs/hooks/useAgentService'

const NONE: readonly AllowlistEntry[] = []

/** ownerKey 是登入代理服務的擁有者地址；沒有登入（null）時不送出請求 */
export function useAllowlistEntries(ownerKey: string | null): readonly AllowlistEntry[] {
  const baseUrl = appConfig.agentServiceUrl
  const client = useMemo(() => (baseUrl ? createAgentServiceClient({ baseUrl }) : null), [baseUrl])
  const load = useAgentLoad<AllowlistEntry[]>(client && ownerKey ? () => client.listAllowlist() : null, `allowlist:${ownerKey ?? ''}`)
  return load.data ?? NONE
}
