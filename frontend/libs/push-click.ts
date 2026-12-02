/**
 * 點擊推播通知後，service worker（public/sw.js）傳給頁面的訊息，以及頁面端的檢查。
 *
 * sw.js 在「已有主控台分頁」時聚焦它並 postMessage({ type: 'x402-push-click', url })，頁面用 router 前往（不整頁重新載入，
 * 記憶體中的登入權杖才不會消失）；沒有分頁時 sw.js 直接 openWindow。
 * 頁面不信任訊息內容：只接受同源、在 /approvals 底下的路徑，查詢字串只保留合法的 id。
 * 這與 sw.js 的 targetFor 是同一條規則（兩邊各自檢查，任何一邊被繞過都不會前往別處）。
 */

export const PUSH_CLICK_MESSAGE = 'x402-push-click'
export const APPROVALS_PATH = '/approvals'
/** 代理服務的請求編號（與 libs/agent-service.ts 的 SERVICE_ID_RE 相同） */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

/** 回傳可以交給 router.push 的路徑（/approvals 或 /approvals?id=…）；訊息不合格時回傳 null */
export function pushClickTarget(data: unknown): string | null {
  if (data === null || typeof data !== 'object') return null
  const msg = data as { type?: unknown; url?: unknown }
  if (msg.type !== PUSH_CLICK_MESSAGE || typeof msg.url !== 'string') return null
  const raw = msg.url
  // 只接受以單一斜線開頭的路徑：擋掉 //host、\host、https://…、javascript:…
  if (raw.length === 0 || raw.length > 300 || raw.charAt(0) !== '/' || raw.charAt(1) === '/' || raw.charAt(1) === '\\' || /[\\\u0000-\u001f]/.test(raw)) return null
  let u: URL
  try {
    u = new URL(raw, 'https://placeholder.invalid')
  } catch {
    return null
  }
  if (u.origin !== 'https://placeholder.invalid' || u.pathname !== APPROVALS_PATH) return null
  const id = u.searchParams.get('id')
  return id !== null && REQUEST_ID_RE.test(id) ? `${APPROVALS_PATH}?id=${encodeURIComponent(id)}` : APPROVALS_PATH
}
