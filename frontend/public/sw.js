/*
 * Settle402 主控台的 service worker：只處理 Web Push，沒有任何快取與離線功能。
 *
 *   push              顯示一則固定文字的通知。推播本身沒有內容（代理服務送的是空 body），
 *                     所以通知不含金額、供應商或請求本文，也不讀取 event.data。
 *   notificationclick 聚焦既有的主控台分頁，並通知頁面前往目標路徑；沒有分頁就開啟該路徑。
 *                     目標路徑只可能是同源的 /approvals：通知的 data 帶有合法的 requestId 時是 /approvals?id=<requestId>，
 *                     其餘（包含現在的空 body 推播，推播裡沒有 requestId）一律是 /approvals。
 *
 * 刻意不做的事：
 *   - 不監聽 fetch、不使用 Cache Storage：頁面與 API 永遠直接走網路，不會有過期的快取。
 *   - 不在 install 時預先快取任何資源。
 *   - 每個 push 都必須顯示通知：Safari 不支援靜默推播，不顯示會被撤銷推播權限。
 *
 * 前端頁面如何接住點擊：navigator.serviceWorker.addEventListener('message', ...)，
 * 收到 { type: 'x402-push-click', url: '/approvals' 或 '/approvals?id=…' } 時以 router 前往該路徑（不整頁重新載入，
 * 避免記憶體中的登入權杖消失）。
 */

const APPROVALS_PATH = '/approvals'
/** 代理服務產生的請求編號（base64url）；與 libs/agent-service.ts 的 SERVICE_ID_RE 相同 */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const NOTIFICATION_TAG = 'x402-pending-approval'

/** service worker 沒有 i18n 框架：依瀏覽器語言挑固定文字，中文以外一律英文 */
function texts() {
  const lang = String((self.navigator && self.navigator.language) || '').toLowerCase()
  return lang.startsWith('zh')
    ? { title: '有新的待簽付款', body: '請開啟 Settle402 檢視並決定是否簽署。' }
    : { title: 'New payment awaiting your signature', body: 'Open Settle402 to review and decide.' }
}

self.addEventListener('install', () => {
  // 沒有要快取的東西，新版 worker 直接接手
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  const t = texts()
  event.waitUntil(
    self.registration.showNotification(t.title, {
      body: t.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      // 同一個 tag 的通知會互相取代，renotify 讓取代時仍然提醒一次
      tag: NOTIFICATION_TAG,
      renotify: true,
      data: { url: APPROVALS_PATH },
    })
  )
})

/**
 * 從通知的 data 決定點擊後要前往的路徑。只允許同源、且在 /approvals 底下的路徑；任何不合格的輸入（外部網址、
 * 協定相對網址、javascript:、反斜線、別的路徑）都退回 /approvals。查詢字串只保留合法的 id，其餘一律丟掉。
 */
function targetFor(data) {
  try {
    if (!data || typeof data !== 'object') return APPROVALS_PATH
    if (typeof data.requestId === 'string' && REQUEST_ID_RE.test(data.requestId)) {
      return APPROVALS_PATH + '?id=' + encodeURIComponent(data.requestId)
    }
    const raw = data.url
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 300) return APPROVALS_PATH
    // 必須是以單一斜線開頭的路徑：擋掉 //evil.com、\evil.com、https://…、javascript:…
    if (raw.charAt(0) !== '/' || raw.charAt(1) === '/' || raw.charAt(1) === '\\' || /[\\\u0000-\u001f]/.test(raw)) return APPROVALS_PATH
    const u = new URL(raw, self.location.origin)
    if (u.origin !== self.location.origin || u.pathname !== APPROVALS_PATH) return APPROVALS_PATH
    const id = u.searchParams.get('id')
    return id !== null && REQUEST_ID_RE.test(id) ? APPROVALS_PATH + '?id=' + encodeURIComponent(id) : APPROVALS_PATH
  } catch (e) {
    return APPROVALS_PATH
  }
}

function sameOrigin(client) {
  try {
    return new URL(client.url).origin === self.location.origin
  } catch (e) {
    return false
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  // 目標路徑由 targetFor 檢查過，不會是外部網址
  const target = targetFor(event.notification.data)
  event.waitUntil(
    (async () => {
      const list = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(sameOrigin)
      if (list.length > 0) {
        // 優先使用已經在 /approvals 的分頁，其次是任一個主控台分頁
        const onApprovals = list.find((c) => {
          try {
            return new URL(c.url).pathname === APPROVALS_PATH
          } catch (e) {
            return false
          }
        })
        const client = onApprovals || list[0]
        try {
          if ('focus' in client) await client.focus()
        } catch (e) {
          /* 無法聚焦（例如分頁已被關閉）就改開新視窗 */
          if (self.clients.openWindow) return self.clients.openWindow(target)
          return undefined
        }
        // 頁面收到訊息後用 router 前往（不整頁重新載入，記憶體中的登入權杖才不會消失）
        client.postMessage({ type: 'x402-push-click', url: target })
        return undefined
      }
      if (self.clients.openWindow) return self.clients.openWindow(target)
      return undefined
    })()
  )
})
