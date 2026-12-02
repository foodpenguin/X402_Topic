/**
 * Web Push（PWA）的瀏覽器端：支援判斷、註冊 service worker、訂閱與取消訂閱、目前狀態。
 *
 * 流程（規劃 AGENT_APPROVAL_PLAN_2026-12.md §6.7）：
 *   擁有者把主控台加到主畫面 → 在介面上按「開啟通知」→ subscribePush() →
 *   瀏覽器向推播服務訂閱（用代理服務的 VAPID 公鑰）→ 訂閱內容送到代理服務（Bearer 驗證）。
 *   之後代理服務有新的待簽請求時送出「空 body」的推播，public/sw.js 顯示固定文字，點擊後前往 /approvals。
 *   推播不含任何請求內容；訂閱內容（endpoint 與金鑰）是這個瀏覽器與代理服務之間的能力憑證，不要記錄或外傳。
 *
 * 重要限制：
 *   - subscribePush 必須在「使用者操作」（click／tap）的事件處理函式中直接呼叫，而且在它之前不要有任何 await：
 *     Notification.requestPermission() 要在使用者操作的同一個呼叫堆疊內發出（iOS 與 Safari 嚴格要求）。
 *     想避免權限通過後才去抓 VAPID 公鑰造成的延遲，可以在頁面載入時先呼叫 fetchVapidPublicKey()，把結果傳給 subscribePush。
 *   - iOS／iPadOS 16.4 以上，只有「從主畫面開啟」的 Web App（standalone）才有 PushManager 與通知權限；
 *     在 Safari 分頁裡不行。主畫面的 Web App 與 Safari 的儲存空間是分開的，要在 Web App 裡重新登入。
 *   - 這個檔案不處理任何私鑰，也不快取任何頁面或 API。
 */

// ── 型別（只宣告用到的部分，方便以替身測試） ────────────────────────────────

export interface PushSubscriptionLike {
  endpoint: string
  options?: { applicationServerKey?: ArrayBuffer | null }
  toJSON(): { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
  unsubscribe(): Promise<boolean>
}

export interface PushManagerLike {
  getSubscription(): Promise<PushSubscriptionLike | null>
  subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }): Promise<PushSubscriptionLike>
}

export interface RegistrationLike {
  pushManager?: PushManagerLike
}

export interface PushEnv {
  /** 預設 globalThis.window；測試可傳入替身 */
  window?: { PushManager?: unknown; matchMedia?: (q: string) => { matches: boolean } } | undefined
  navigator?: {
    userAgent?: string
    platform?: string
    maxTouchPoints?: number
    standalone?: boolean
    serviceWorker?: {
      register(url: string, options?: { scope?: string; updateViaCache?: string }): Promise<RegistrationLike>
      ready: Promise<RegistrationLike>
      getRegistration(scope?: string): Promise<RegistrationLike | undefined>
    }
  }
  Notification?: { permission: string; requestPermission(): Promise<string> } | undefined
  fetch?: (input: string, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>
  isSecureContext?: boolean
}

function resolveEnv(env?: PushEnv): Required<Pick<PushEnv, 'window' | 'navigator' | 'Notification' | 'fetch' | 'isSecureContext'>> {
  const g = globalThis as unknown as PushEnv & { window?: PushEnv['window'] }
  return {
    window: env && 'window' in env ? env.window : g.window,
    navigator: env && 'navigator' in env ? env.navigator : g.navigator,
    Notification: env && 'Notification' in env ? env.Notification : g.Notification,
    fetch: env?.fetch ?? (g.fetch ? g.fetch.bind(globalThis) : undefined),
    isSecureContext: env && 'isSecureContext' in env ? env.isSecureContext : g.isSecureContext,
  } as Required<Pick<PushEnv, 'window' | 'navigator' | 'Notification' | 'fetch' | 'isSecureContext'>>
}

// ── 錯誤 ──────────────────────────────────────────────────────────────────────

export type PushErrorCode =
  | 'unsupported'
  | 'permission-denied'
  | 'permission-dismissed'
  | 'vapid-unavailable'
  | 'subscribe-failed'
  | 'server-rejected'
  | 'unauthorized'
  | 'network'

export class PushError extends Error {
  readonly code: PushErrorCode
  readonly status?: number
  /** 代理服務回傳的機器可讀錯誤碼（例如服務沒有啟用推播時的 push_disabled）；只在 server-rejected 時有值 */
  readonly serverCode?: string
  constructor(code: PushErrorCode, message: string, status?: number, serverCode?: string) {
    super(message)
    this.name = 'PushError'
    this.code = code
    if (status !== undefined) this.status = status
    if (serverCode !== undefined) this.serverCode = serverCode
  }
}

// ── base64url ────────────────────────────────────────────────────────────────

/** base64url（有無填充皆可）→ 位元組。applicationServerKey 要的是 Uint8Array */
export function urlBase64ToUint8Array(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(input)) throw new Error('不是合法的 base64url 字串')
  const padded = input.replace(/=+$/, '')
  const base64 = (padded + '='.repeat((4 - (padded.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** 位元組 → base64url（無填充） */
export function uint8ArrayToUrlBase64(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let s = ''
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i])
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// ── 支援判斷 ─────────────────────────────────────────────────────────────────

export type PushUnsupportedReason =
  | 'insecure-context' // 不是 https（localhost 除外）
  | 'no-service-worker'
  | 'ios-needs-standalone' // iOS／iPadOS：必須從主畫面開啟
  | 'no-push-manager'
  | 'no-notification'

export type PushSupport = { supported: true } | { supported: false; reason: PushUnsupportedReason }

/** iOS／iPadOS（含 iPadOS 以桌面版 UA 自稱 Mac 的情況） */
export function isIos(env?: PushEnv): boolean {
  const { navigator: nav } = resolveEnv(env)
  if (!nav) return false
  if (/iPad|iPhone|iPod/.test(nav.userAgent || '')) return true
  return nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1
}

/** 是否從主畫面以獨立視窗開啟（iOS 的 navigator.standalone，或標準的 display-mode） */
export function isStandalone(env?: PushEnv): boolean {
  const { navigator: nav, window: win } = resolveEnv(env)
  if (nav?.standalone === true) return true
  try {
    return !!win?.matchMedia?.('(display-mode: standalone)').matches
  } catch {
    return false
  }
}

/** 詳細的支援判斷（含不支援的原因，讓介面能提示「請先加入主畫面」） */
export function getPushSupport(env?: PushEnv): PushSupport {
  const e = resolveEnv(env)
  if (e.isSecureContext === false) return { supported: false, reason: 'insecure-context' }
  if (!e.navigator || !e.navigator.serviceWorker) return { supported: false, reason: 'no-service-worker' }
  // iOS 的 Safari 分頁裡沒有 PushManager，先判斷它才能給出正確的原因
  if (isIos(env) && !isStandalone(env)) return { supported: false, reason: 'ios-needs-standalone' }
  if (!e.window || !e.window.PushManager) return { supported: false, reason: 'no-push-manager' }
  if (!e.Notification) return { supported: false, reason: 'no-notification' }
  return { supported: true }
}

export function isPushSupported(env?: PushEnv): boolean {
  return getPushSupport(env).supported
}

// ── service worker ───────────────────────────────────────────────────────────

export const SERVICE_WORKER_URL = '/sw.js'

/** 註冊 /sw.js（範圍是整個站），並等到它啟用。頁面載入時呼叫一次即可，重複呼叫是安全的 */
export async function registerServiceWorker(env?: PushEnv): Promise<RegistrationLike> {
  const e = resolveEnv(env)
  if (!e.navigator?.serviceWorker) throw new PushError('unsupported', '這個瀏覽器不支援 service worker')
  // updateViaCache: 'none'：sw.js 本身不走 HTTP 快取，才能及時更新
  await e.navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: '/', updateViaCache: 'none' })
  return e.navigator.serviceWorker.ready
}

// ── 與代理服務溝通 ───────────────────────────────────────────────────────────

function endpointUrl(serviceUrl: string, path: string): string {
  let u: URL
  try {
    u = new URL(serviceUrl)
  } catch {
    throw new PushError('network', '代理服務網址不正確')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new PushError('network', '代理服務網址不正確')
  return new URL(path, u.origin).href
}

async function callService(
  e: ReturnType<typeof resolveEnv>,
  serviceUrl: string,
  bearer: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  if (!e.fetch) throw new PushError('network', '沒有 fetch')
  let res: Pick<Response, 'ok' | 'status' | 'json'>
  try {
    res = await e.fetch(endpointUrl(serviceUrl, path), {
      method,
      headers: { Authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: 'no-store',
      credentials: 'omit', // 只用 Bearer，不帶 cookie
    })
  } catch (err) {
    if (err instanceof PushError) throw err
    throw new PushError('network', '連不上代理服務')
  }
  let json: unknown = null
  try {
    json = await res.json()
  } catch {
    /* 沒有 JSON body */
  }
  if (res.status === 401) throw new PushError('unauthorized', '登入已失效，請重新登入', 401)
  if (!res.ok) {
    const code = json && typeof json === 'object' ? (json as { error?: unknown }).error : undefined
    throw new PushError('server-rejected', `代理服務拒絕了請求（${typeof code === 'string' ? code : res.status}）`, res.status, typeof code === 'string' ? code.slice(0, 64) : undefined)
  }
  return { status: res.status, json }
}

/** 取得代理服務的 VAPID 公鑰（base64url）。想縮短 subscribePush 的延遲，可在頁面載入時先呼叫 */
export async function fetchVapidPublicKey(serviceUrl: string, bearer: string, env?: PushEnv): Promise<string> {
  const e = resolveEnv(env)
  const { json } = await callService(e, serviceUrl, bearer, 'GET', '/console/push/vapid-public-key')
  const key = json && typeof json === 'object' ? (json as { publicKey?: unknown }).publicKey : undefined
  if (typeof key !== 'string' || key.length === 0) throw new PushError('vapid-unavailable', '代理服務沒有提供推播公鑰')
  return key
}

/**
 * 目前的瀏覽器訂閱；還沒註冊過 service worker 就沒有訂閱。
 * 不用 serviceWorker.ready：沒有註冊任何 worker 時它永遠不會 resolve，會讓狀態查詢卡住。
 */
async function currentSubscription(e: ReturnType<typeof resolveEnv>): Promise<PushSubscriptionLike | null> {
  const registration = await e.navigator!.serviceWorker!.getRegistration('/')
  if (!registration || !registration.pushManager) return null
  return registration.pushManager.getSubscription()
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false
  const x = new Uint8Array(a)
  if (x.length !== b.length) return false
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false
  return true
}

// ── 訂閱 ─────────────────────────────────────────────────────────────────────

export interface SubscribeOptions {
  /** 預先取得的 VAPID 公鑰（fetchVapidPublicKey）；沒有就在權限通過後才去抓 */
  vapidPublicKey?: string
  env?: PushEnv
}

/**
 * 開啟推播：要求通知權限 → 向推播服務訂閱 → 把訂閱送到代理服務。
 *
 * **只能在使用者操作的事件處理函式中呼叫，而且呼叫之前不要有 await**（見檔案開頭）。
 * 回傳瀏覽器端的訂閱 endpoint 的「是否為新建」；不回傳 endpoint 本身。
 * 失敗時拋 PushError；若這次呼叫新建的瀏覽器訂閱沒能送到代理服務，會把它撤回，避免留下代理服務不知道的訂閱。
 */
export async function subscribePush(serviceUrl: string, bearer: string, options: SubscribeOptions = {}): Promise<{ created: boolean }> {
  const e = resolveEnv(options.env)
  const support = getPushSupport(options.env)
  if (!support.supported) throw new PushError('unsupported', `不支援推播（${support.reason}）`)

  // 第一個非同步動作就是請求權限，保持在使用者操作的呼叫堆疊內
  const permission = await e.Notification!.requestPermission()
  if (permission === 'denied') throw new PushError('permission-denied', '通知權限被拒絕，請到瀏覽器或系統設定開啟')
  if (permission !== 'granted') throw new PushError('permission-dismissed', '尚未允許通知')

  // 註冊（重複呼叫安全）並等 worker 啟用；pushManager.subscribe 需要已啟用的 worker
  const registration = await registerServiceWorker(options.env)
  const pm = registration.pushManager
  if (!pm) throw new PushError('unsupported', '這個瀏覽器沒有 PushManager')

  const vapid = options.vapidPublicKey ?? (await fetchVapidPublicKey(serviceUrl, bearer, options.env))
  let key: Uint8Array
  try {
    key = urlBase64ToUint8Array(vapid)
  } catch {
    throw new PushError('vapid-unavailable', '推播公鑰格式不正確')
  }
  if (key.length !== 65 || key[0] !== 0x04) throw new PushError('vapid-unavailable', '推播公鑰格式不正確')

  let sub = await pm.getSubscription()
  let created = false
  if (sub && !sameBytes(sub.options?.applicationServerKey, key)) {
    // 代理服務換過 VAPID 金鑰：舊訂閱已無法使用，撤掉重訂
    await sub.unsubscribe()
    sub = null
  }
  if (!sub) {
    try {
      sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    } catch {
      throw new PushError('subscribe-failed', '向推播服務訂閱失敗')
    }
    created = true
  }

  try {
    await callService(e, serviceUrl, bearer, 'POST', '/console/push/subscribe', sub.toJSON())
  } catch (err) {
    if (created) {
      try {
        await sub.unsubscribe()
      } catch {
        /* 撤回失敗就留著：下次訂閱會重用它並再次送到代理服務 */
      }
    }
    throw err
  }
  return { created }
}

/**
 * 關閉推播：先通知代理服務刪除，再撤銷瀏覽器的訂閱。
 * 代理服務那端失敗（例如登入已過期）時，瀏覽器的訂閱仍會撤銷（之後推播服務回 410，代理服務會自行清掉），
 * 並以 serverNotified: false 回報，讓介面可以提示。
 */
export async function unsubscribePush(
  serviceUrl: string,
  bearer: string,
  env?: PushEnv,
): Promise<{ unsubscribed: boolean; serverNotified: boolean; serverRemoved: boolean }> {
  const e = resolveEnv(env)
  if (!getPushSupport(env).supported) return { unsubscribed: false, serverNotified: false, serverRemoved: false }
  const sub = await currentSubscription(e)
  if (!sub) return { unsubscribed: false, serverNotified: false, serverRemoved: false }
  let serverNotified = true
  let serverRemoved = false
  try {
    const { json } = await callService(e, serviceUrl, bearer, 'POST', '/console/push/unsubscribe', { endpoint: sub.endpoint })
    serverRemoved = !!json && typeof json === 'object' && (json as { removed?: unknown }).removed === true
  } catch {
    serverNotified = false
  }
  const unsubscribed = await sub.unsubscribe()
  return { unsubscribed, serverNotified, serverRemoved }
}

/**
 * 登出（或換帳戶）時使用：讓代理服務不再把推播送給「正在登出的帳戶」。
 * 只通知代理服務刪除這個 endpoint，瀏覽器的訂閱保留——同一個人再登入時由 adoptPushSubscription 自動重新登記，
 * 不必再按一次「開啟通知」；換另一個帳戶登入時則改登記到新帳戶。
 * 但若代理服務那端沒成功（登入已過期、斷線），瀏覽器的訂閱會一併撤銷：代理服務之後送出時推播服務回 410，
 * 代理服務就會自己清掉這筆訂閱，不會一直留在上一個帳戶名下。
 * 不拋錯（盡力而為）；回傳是否通知成功與瀏覽器訂閱是否被撤銷。
 */
export async function releasePushSubscription(serviceUrl: string, bearer: string, env?: PushEnv): Promise<{ serverReleased: boolean; browserRevoked: boolean }> {
  try {
    const e = resolveEnv(env)
    if (!getPushSupport(env).supported) return { serverReleased: false, browserRevoked: false }
    const sub = await currentSubscription(e)
    if (!sub) return { serverReleased: false, browserRevoked: false }
    try {
      await callService(e, serviceUrl, bearer, 'POST', '/console/push/unsubscribe', { endpoint: sub.endpoint })
      return { serverReleased: true, browserRevoked: false }
    } catch {
      let browserRevoked = false
      try {
        browserRevoked = await sub.unsubscribe()
      } catch {
        browserRevoked = false
      }
      return { serverReleased: false, browserRevoked }
    }
  } catch {
    return { serverReleased: false, browserRevoked: false }
  }
}

/**
 * 登入後把「這個瀏覽器已有的訂閱」重新登記到目前登入的帳戶（不問權限、不新建訂閱）。
 * 代理服務的 /subscribe 對已存在的 endpoint 是「改綁到呼叫者」，所以這是冪等的：
 * 同一個人重複呼叫沒有副作用；換了一個帳戶登入時，這個裝置的通知會改送給新帳戶，不再送給上一個帳戶。
 *   - none：瀏覽器沒有訂閱，什麼都不做
 *   - adopted：已登記到目前帳戶
 *   - stale：訂閱用的 VAPID 金鑰與代理服務現在的不同（無法再收到推播），已撤銷，使用者需重新開啟
 * 失敗時拋 PushError（unauthorized、server-rejected、network…），呼叫端自行決定是否重試。
 */
export async function adoptPushSubscription(serviceUrl: string, bearer: string, env?: PushEnv): Promise<{ result: 'none' | 'adopted' | 'stale' }> {
  const e = resolveEnv(env)
  if (!getPushSupport(env).supported) return { result: 'none' }
  const sub = await currentSubscription(e)
  if (!sub) return { result: 'none' }
  const vapid = await fetchVapidPublicKey(serviceUrl, bearer, env)
  let key: Uint8Array
  try {
    key = urlBase64ToUint8Array(vapid)
  } catch {
    throw new PushError('vapid-unavailable', '推播公鑰格式不正確')
  }
  if (!sameBytes(sub.options?.applicationServerKey, key)) {
    try {
      await sub.unsubscribe()
    } catch {
      /* 撤銷失敗就留著：使用者按「開啟通知」時 subscribePush 會再處理 */
    }
    return { result: 'stale' }
  }
  await callService(e, serviceUrl, bearer, 'POST', '/console/push/subscribe', sub.toJSON())
  return { result: 'adopted' }
}

const adoptions = new Map<string, Promise<{ result: 'none' | 'adopted' | 'stale' }>>()

/**
 * adoptPushSubscription 的「每個權杖只做一次」版本：登入流程與 /agent 頁的推播卡片都會呼叫，同一個權杖只會送一次請求，
 * 兩邊共用同一個結果。失敗時不記住（下次呼叫會重試）。
 */
export function adoptPushSubscriptionOnce(serviceUrl: string, bearer: string, env?: PushEnv): Promise<{ result: 'none' | 'adopted' | 'stale' }> {
  const key = `${serviceUrl}
${bearer}`
  const existing = adoptions.get(key)
  if (existing) return existing
  const p = adoptPushSubscription(serviceUrl, bearer, env)
  adoptions.set(key, p)
  p.then(
    () => {
      // 只留最近幾個權杖的結果，避免無限增長
      while (adoptions.size > 8) {
        const oldest = adoptions.keys().next().value
        if (oldest === undefined) break
        adoptions.delete(oldest)
      }
    },
    () => {
      if (adoptions.get(key) === p) adoptions.delete(key)
    },
  )
  return p
}

/** 測試用：清掉 adoptPushSubscriptionOnce 記住的結果 */
export function resetAdoptionsForTest(): void {
  adoptions.clear()
}

// ── 狀態 ─────────────────────────────────────────────────────────────────────

export interface PushState {
  supported: boolean
  /** 不支援的原因（supported 為 false 時） */
  reason?: PushUnsupportedReason
  /** 'unsupported' 表示瀏覽器沒有 Notification API */
  permission: 'default' | 'granted' | 'denied' | 'unsupported'
  /** 這個瀏覽器目前是否有推播訂閱（不代表代理服務那端一定有記錄） */
  subscribed: boolean
}

export async function getPushState(env?: PushEnv): Promise<PushState> {
  const e = resolveEnv(env)
  const support = getPushSupport(env)
  const permission = e.Notification ? (e.Notification.permission as PushState['permission']) : 'unsupported'
  if (!support.supported) return { supported: false, reason: support.reason, permission, subscribed: false }
  let subscribed = false
  try {
    subscribed = !!(await currentSubscription(e))
  } catch {
    subscribed = false
  }
  return { supported: true, permission, subscribed }
}
