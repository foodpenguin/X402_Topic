'use client'
import { t } from '@/libs/i18n'

/**
 * /agent 頁「推播通知」的 React 接線：這個瀏覽器的推播狀態、啟用與停用（libs/push.ts）。
 *
 * 啟用必須由使用者操作（click）直接觸發：subscribePush 的第一個非同步動作是 Notification.requestPermission()，
 * 它之前不能有 await（iOS 與 Safari 嚴格要求）。所以 VAPID 公鑰在登入後先預取，enable() 一進來就呼叫 subscribePush。
 * 推播不含任何請求內容；點通知後的導向在 public/sw.js 與 js/components/agent/PushClickListener.tsx。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { agentSessionStore } from '@/libs/agent-service'
import { describePushError, isPushDisabledError, pushCardView, type PushBinding, type PushCardView } from '@/libs/agent-push-ui'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'
import { adoptPushSubscriptionOnce, fetchVapidPublicKey, getPushState, PushError, subscribePush, unsubscribePush, type PushState } from '@/libs/push'

export interface AgentPushState {
  view: PushCardView
  state: PushState | null
  busy: 'enable' | 'disable' | null
  error: string | null
  /** 成功後或需要提醒時的說明 */
  notice: string | null
  enable: () => void
  disable: () => void
}

export function useAgentPush(svc: AgentServiceState): AgentPushState {
  const baseUrl = svc.baseUrl
  const token = svc.session?.token ?? null
  const [state, setState] = useState<PushState | null>(null)
  const [serviceDisabled, setServiceDisabled] = useState(false)
  const [busy, setBusy] = useState<AgentPushState['busy']>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [binding, setBinding] = useState<PushBinding>('ok')
  const vapid = useRef<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    const next = await getPushState()
    if (alive.current) setState(next)
  }, [])

  // 進頁面時查一次；使用者去系統設定改過權限後切回來，再查一次
  useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  // 登入後先預取 VAPID 公鑰：縮短 enable() 裡權限通過到訂閱之間的延遲，也能提早得知服務是否啟用推播（503）
  const supported = state?.supported === true
  useEffect(() => {
    if (!baseUrl || !token || !supported) return
    let cancelled = false
    fetchVapidPublicKey(baseUrl, token).then(
      (key) => {
        if (cancelled) return
        vapid.current = key
        setServiceDisabled(false)
      },
      (e: unknown) => {
        if (cancelled) return
        vapid.current = null
        if (isPushDisabledError(e)) setServiceDisabled(true)
        else if (e instanceof PushError && e.code === 'unauthorized') agentSessionStore.clear(token)
        // 其他失敗（網路等）不在這裡顯示：按下啟用時 subscribePush 會再取一次並回報原因
      }
    )
    return () => {
      cancelled = true
    }
  }, [baseUrl, token, supported])

  // 登入後（或換帳戶登入後）：這個瀏覽器若已有訂閱，把它登記到目前帳戶。代理服務對已存在的 endpoint 是「改綁到呼叫者」，
  // 否則上一個登入的帳戶會繼續收到這個裝置的通知，而目前帳戶看到「已開啟」卻收不到。登入流程（useAgentService.login）也會做同一件事，
  // adoptPushSubscriptionOnce 讓同一個權杖只送一次請求。
  useEffect(() => {
    if (!baseUrl || !token || !supported) {
      setBinding('ok')
      return
    }
    let cancelled = false
    setBinding('pending')
    adoptPushSubscriptionOnce(baseUrl, token).then(
      (r) => {
        if (cancelled) return
        setBinding('ok')
        // stale：舊訂閱已被撤銷，重新讀狀態（顯示成未開啟）
        if (r.result !== 'none') void refresh()
      },
      (e: unknown) => {
        if (cancelled) return
        if (e instanceof PushError && e.code === 'unauthorized') {
          agentSessionStore.clear(token)
          setBinding('ok')
        } else if (isPushDisabledError(e)) {
          // 服務沒有啟用推播：沒有東西可登記，也不會送出通知
          setServiceDisabled(true)
          setBinding('ok')
        } else {
          setBinding('failed')
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [baseUrl, token, supported, refresh])

  const enable = useCallback(() => {
    if (!baseUrl || !token || busy) return
    setBusy('enable')
    setError(null)
    setNotice(null)
    // 注意：從 click 到 subscribePush 內的 requestPermission 之間不能有 await
    subscribePush(baseUrl, token, { vapidPublicKey: vapid.current ?? undefined })
      .then(
        () => {
          if (!alive.current) return
          setBinding('ok')
          setNotice(t("已開啟。之後有新的待簽付款時，這個裝置會收到通知；通知不含金額或請求內容，點開後前往待簽付款頁。"))
        },
        (e: unknown) => {
          if (!alive.current) return
          if (isPushDisabledError(e)) setServiceDisabled(true)
          if (e instanceof PushError && e.code === 'unauthorized') agentSessionStore.clear(token)
          setError(describePushError(e))
        }
      )
      .finally(() => {
        if (!alive.current) return
        setBusy(null)
        void refresh()
      })
  }, [baseUrl, token, busy, refresh])

  const disable = useCallback(() => {
    if (!baseUrl || !token || busy) return
    setBusy('disable')
    setError(null)
    setNotice(null)
    unsubscribePush(baseUrl, token)
      .then(
        (r) => {
          if (!alive.current) return
          if (!r.serverNotified) setNotice(t("這個瀏覽器的推播已關閉，但代理服務那邊沒有確認（可能是登入已過期或服務沒有回應）。代理服務之後收到推播服務的失效回應時會自動清除。"))
          else if (!r.serverRemoved) setNotice(t("這個瀏覽器的推播已關閉，但代理服務沒有把這個裝置登記在目前的帳戶下（可能還登記在上一個登入的帳戶）。代理服務之後收到推播服務的失效回應時會自動清除。"))
          else setNotice(t("已關閉這個裝置的推播通知。"))
        },
        (e: unknown) => {
          if (alive.current) setError(describePushError(e))
        }
      )
      .finally(() => {
        if (!alive.current) return
        setBusy(null)
        void refresh()
      })
  }, [baseUrl, token, busy, refresh])

  const view = pushCardView({ signedIn: token !== null, state, serviceDisabled, binding })
  return { view, state, busy, error, notice, enable, disable }
}
