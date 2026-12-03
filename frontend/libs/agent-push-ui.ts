import { t } from '@/libs/i18n'
import { PushError, type PushState, type PushUnsupportedReason } from '@/libs/push'

/**
 * /agent 頁「推播通知」卡片的判斷與文字（純函式，不含 React，可直接以 node 測試）。
 * 瀏覽器與代理服務的實際呼叫在 libs/push.ts，React 的接線在 libs/hooks/useAgentPush.ts。
 */

export type PushCardView =
  /** 還沒查完這個瀏覽器的支援狀態 */
  | { kind: 'loading' }
  /** 不支援；needsHomeScreen 為 true 是 iOS／iPadOS 的 Safari 分頁：要先加入主畫面 */
  | { kind: 'unsupported'; reason: PushUnsupportedReason; needsHomeScreen: boolean }
  /** 支援，但還沒登入代理服務（訂閱要用登入權杖） */
  | { kind: 'signed-out' }
  /** 代理服務沒有啟用推播（503 push_disabled） */
  | { kind: 'service-disabled' }
  /** 瀏覽器的通知權限是「拒絕」：網頁不能再詢問，要使用者到瀏覽器或系統設定打開 */
  | { kind: 'permission-denied' }
  | { kind: 'off' }
  /** 這個瀏覽器已訂閱；serviceDisabled 為 true 表示代理服務現在不送推播（仍可關閉這個瀏覽器的訂閱） */
  | { kind: 'on'; serviceDisabled: boolean }

/**
 * 這個瀏覽器已有的訂閱，在代理服務那端是否已登記在「目前登入的帳戶」名下：
 *   - pending：登入後正在把訂閱重新登記到目前帳戶（還不知道，不能顯示「已開啟」）
 *   - ok：已登記（或不需要登記）
 *   - failed：登記失敗：代理服務那端可能仍在上一個帳戶名下，所以不能顯示「已開啟」；顯示「未開啟」，按下開啟會重新登記
 */
export type PushBinding = 'pending' | 'ok' | 'failed'

export function pushCardView(input: { signedIn: boolean; state: PushState | null; serviceDisabled: boolean; binding?: PushBinding }): PushCardView {
  const { state } = input
  const binding = input.binding ?? 'ok'
  if (state === null) return { kind: 'loading' }
  if (!state.supported) return { kind: 'unsupported', reason: state.reason ?? 'no-push-manager', needsHomeScreen: state.reason === 'ios-needs-standalone' }
  if (!input.signedIn) return { kind: 'signed-out' }
  // 已訂閱的先顯示「已開啟」：即使服務暫時停用推播，擁有者仍要能關閉這個瀏覽器的訂閱
  if (state.subscribed && binding === 'pending') return { kind: 'loading' }
  if (state.subscribed && binding === 'ok') return { kind: 'on', serviceDisabled: input.serviceDisabled }
  if (input.serviceDisabled) return { kind: 'service-disabled' }
  if (state.permission === 'denied') return { kind: 'permission-denied' }
  return { kind: 'off' }
}

/** 不支援的原因（給使用者看的說明） */
export function describeUnsupportedReason(reason: PushUnsupportedReason): string {
  switch (reason) {
    case 'insecure-context':
      return t("推播只能在 https（或 localhost）下使用，這個網址不是安全連線。")
    case 'no-service-worker':
      return t("這個瀏覽器不支援 service worker，無法接收推播。")
    case 'ios-needs-standalone':
      return t("iPhone 與 iPad 必須先把 Settle402 加入主畫面，再從主畫面的圖示開啟，才能開啟通知；在 Safari 分頁裡不能。")
    case 'no-push-manager':
      return t("這個瀏覽器不支援 Web Push。")
    case 'no-notification':
      return t("這個瀏覽器不支援系統通知。")
    default:
      return t("這個瀏覽器不支援推播。")
  }
}

/** 是否代表「代理服務沒有啟用推播」 */
export function isPushDisabledError(error: unknown): boolean {
  return error instanceof PushError && error.code === 'server-rejected' && (error.serverCode === 'push_disabled' || error.status === 503)
}

/** 開啟或關閉推播失敗時的說明。代理服務的訊息是單一語言，這裡一律以錯誤碼對應到可翻譯的句子 */
export function describePushError(error: unknown): string {
  if (!(error instanceof PushError)) return error instanceof Error && error.message ? error.message.slice(0, 200) : t("發生未預期的錯誤")
  switch (error.code) {
    case 'unsupported':
      return t("這個瀏覽器目前無法使用推播。")
    case 'permission-denied':
      return t("通知權限被拒絕。請到瀏覽器或系統的設定，允許這個網站的通知後再試。")
    case 'permission-dismissed':
      return t("沒有允許通知，所以沒有開啟推播。")
    case 'vapid-unavailable':
      return t("代理服務沒有提供有效的推播公鑰，無法開啟推播。")
    case 'subscribe-failed':
      return t("向瀏覽器的推播服務訂閱失敗，請稍後再試。")
    case 'unauthorized':
      return t("登入已失效，請重新登入。")
    case 'network':
      return t("連不上代理服務。請確認網路連線，以及代理服務是否在線上。")
    default:
      break
  }
  if (isPushDisabledError(error)) return t("服務未啟用推播。")
  if (error.serverCode === 'subscription_limit') return t("這個帳戶的推播訂閱數已達上限。請先在其他不用的裝置關閉通知，再回來開啟。")
  if (error.status === 429 || error.serverCode === 'rate_limited') return t("請求太頻繁，請稍後再試。")
  if (error.serverCode === 'invalid_subscription') return t("代理服務不接受這個瀏覽器的推播訂閱。")
  return t("代理服務拒絕了這個請求（{0}）。", error.serverCode ?? String(error.status ?? ''))
}

/** 通知權限的顯示文字 */
export function permissionLabel(permission: PushState['permission']): string {
  switch (permission) {
    case 'granted':
      return t("已允許")
    case 'denied':
      return t("已拒絕")
    case 'default':
      return t("尚未詢問")
    default:
      return t("不支援")
  }
}
