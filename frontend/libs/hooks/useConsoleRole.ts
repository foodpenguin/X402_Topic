'use client'

/**
 * 入口選的身分（libs/role.ts 的偏好）。伺服器端繪製與第一次繪製時還讀不到 localStorage，
 * `loaded` 為 false；之後才有真正的值，沒有存過是 null。
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { readRole, subscribeRole, type ConsoleRole } from '@/libs/role'

export function useConsoleRole(): { role: ConsoleRole | null; loaded: boolean } {
  const role = useSyncExternalStore(subscribeRole, readRole, () => null)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => setLoaded(true), [])
  return { role: loaded ? role : null, loaded }
}

