'use client'

/**
 * 接住 service worker 的「點擊通知」訊息（libs/push-click.ts），以 router 前往 /approvals（?id=…）。
 * 掛在全站的 Provider 裡：不論擁有者當時停在哪一頁（含公開頁面）都能前往；不渲染任何畫面。
 * 沒有 service worker（不支援或尚未註冊）時什麼都不做。
 */
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'
import { pushClickTarget } from '@/libs/push-click'

export default function PushClickListener() {
  const router = useRouter()
  useEffect(() => {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    if (!sw) return
    const onMessage = (event: MessageEvent) => {
      // service worker 傳來的訊息 origin 是本站；其他來源一律忽略
      if (event.origin && event.origin !== window.location.origin) return
      const target = pushClickTarget(event.data)
      if (target) router.push(target)
    }
    sw.addEventListener('message', onMessage)
    return () => sw.removeEventListener('message', onMessage)
  }, [router])
  return null
}
