'use client'

import { useEffect, useState } from 'react'

/** 目前時間（Unix 秒），每 intervalMs 更新一次。用於倒數與「多久之前」的顯示。 */
export function useNowSec(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}
