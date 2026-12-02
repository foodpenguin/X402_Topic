import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'
import {
  PushError,
  adoptPushSubscription,
  adoptPushSubscriptionOnce,
  fetchVapidPublicKey,
  getPushSupport,
  getPushState,
  isIos,
  isPushSupported,
  isStandalone,
  registerServiceWorker,
  releasePushSubscription,
  resetAdoptionsForTest,
  subscribePush,
  uint8ArrayToUrlBase64,
  unsubscribePush,
  urlBase64ToUint8Array,
} from '../push.ts'
import { PUSH_CLICK_MESSAGE, pushClickTarget } from '../push-click.ts'

/** 65 位元組、0x04 開頭的假 VAPID 公鑰 */
const VAPID_BYTES = Uint8Array.from([0x04, ...Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff)])
const VAPID = uint8ArrayToUrlBase64(VAPID_BYTES)
const SERVICE = 'https://agent.example.com'
const BEARER = 'x402s_test-token'
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc'

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36'
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'

/** 組一個可記錄呼叫順序的假瀏覽器環境 */
function makeEnv(opts = {}) {
  const log = []
  const calls = { fetch: [], subscribe: [], unsubscribed: 0 }
  let current = opts.existingSub === undefined ? null : opts.existingSub
  const makeSub = (endpoint = ENDPOINT, key = VAPID_BYTES) => ({
    endpoint,
    options: { applicationServerKey: key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) },
    toJSON: () => ({ endpoint, keys: { p256dh: 'P', auth: 'A' } }),
    unsubscribe: async () => {
      log.push('sub.unsubscribe')
      calls.unsubscribed++
      current = null
      return true
    },
  })
  const pushManager = {
    getSubscription: async () => {
      log.push('getSubscription')
      return current
    },
    subscribe: async (o) => {
      log.push('subscribe')
      calls.subscribe.push(o)
      if (opts.subscribeFails) throw new Error('push service down')
      current = makeSub()
      return current
    },
  }
  const registration = { pushManager }
  const env = {
    isSecureContext: true,
    window: { PushManager: function PushManager() {}, matchMedia: () => ({ matches: false }) },
    navigator: {
      userAgent: CHROME_UA,
      platform: 'Win32',
      maxTouchPoints: 0,
      serviceWorker: {
        register: async (url, options) => {
          log.push(`register ${url} ${options?.scope}`)
          return registration
        },
        ready: Promise.resolve(registration),
        getRegistration: async () => (opts.noRegistration ? undefined : registration),
      },
    },
    Notification: {
      permission: opts.permission ?? 'default',
      requestPermission: async () => {
        log.push('requestPermission')
        return opts.requestResult ?? 'granted'
      },
    },
    fetch: async (url, init) => {
      log.push(`fetch ${init?.method} ${new URL(url).pathname}`)
      calls.fetch.push({ url, init })
      const path = new URL(url).pathname
      const status = opts.serverStatus?.[path] ?? 200
      const body = path.endsWith('vapid-public-key')
        ? { publicKey: opts.vapidFromServer ?? VAPID }
        : path.endsWith('/unsubscribe')
          ? { ok: true, removed: opts.removed ?? true }
          : { ok: true }
      return { ok: status >= 200 && status < 300, status, json: async () => (status >= 400 ? { error: 'x' } : body) }
    },
    ...(opts.env || {}),
  }
  return { env, log, calls, makeSub, setCurrent: (s) => (current = s) }
}

// ── base64url ────────────────────────────────────────────────────────────────

test('base64url：往返一致，接受有或沒有填充，拒絕非法字元', () => {
  assert.equal(VAPID.length, 87)
  assert.deepEqual(Array.from(urlBase64ToUint8Array(VAPID)), Array.from(VAPID_BYTES))
  assert.deepEqual(Array.from(urlBase64ToUint8Array(VAPID + '=')), Array.from(VAPID_BYTES))
  // 含 - 與 _（對應 + 與 /）
  const bytes = Uint8Array.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f])
  const enc = uint8ArrayToUrlBase64(bytes)
  assert.match(enc, /^[A-Za-z0-9_-]+$/)
  assert.ok(enc.includes('-') || enc.includes('_'))
  assert.deepEqual(Array.from(urlBase64ToUint8Array(enc)), Array.from(bytes))
  assert.deepEqual(Array.from(urlBase64ToUint8Array('')), [])
  assert.throws(() => urlBase64ToUint8Array('ab+/'), /base64url/)
  assert.throws(() => urlBase64ToUint8Array('a b'), /base64url/)
  // ArrayBuffer 也能轉
  assert.equal(uint8ArrayToUrlBase64(VAPID_BYTES.buffer.slice(0)), VAPID)
})

// ── 支援判斷 ─────────────────────────────────────────────────────────────────

test('支援判斷：桌面 Chrome 支援；各種缺項給出明確原因', () => {
  const { env } = makeEnv()
  assert.deepEqual(getPushSupport(env), { supported: true })
  assert.equal(isPushSupported(env), true)

  assert.deepEqual(getPushSupport({ ...env, isSecureContext: false }), { supported: false, reason: 'insecure-context' })
  assert.deepEqual(getPushSupport({ ...env, navigator: { ...env.navigator, serviceWorker: undefined } }), { supported: false, reason: 'no-service-worker' })
  assert.deepEqual(getPushSupport({ ...env, window: {} }), { supported: false, reason: 'no-push-manager' })
  assert.deepEqual(getPushSupport({ ...env, Notification: undefined }), { supported: false, reason: 'no-notification' })
  assert.equal(isPushSupported({ ...env, window: undefined }), false)
})

test('支援判斷：iOS 在 Safari 分頁不支援（需先加入主畫面）；從主畫面開啟（standalone）才支援', () => {
  const { env } = makeEnv()
  const iosTab = { ...env, navigator: { ...env.navigator, userAgent: IPHONE_UA, platform: 'iPhone', maxTouchPoints: 5 }, window: { matchMedia: () => ({ matches: false }) } }
  assert.equal(isIos(iosTab), true)
  assert.equal(isStandalone(iosTab), false)
  // 分頁裡沒有 PushManager，但原因要是「需要主畫面」而不是「沒有 PushManager」
  assert.deepEqual(getPushSupport(iosTab), { supported: false, reason: 'ios-needs-standalone' })
  // 即使有 PushManager，iOS 的分頁也視為不支援
  assert.deepEqual(getPushSupport({ ...iosTab, window: { PushManager() {}, matchMedia: () => ({ matches: false }) } }), { supported: false, reason: 'ios-needs-standalone' })

  const iosApp = { ...iosTab, navigator: { ...iosTab.navigator, standalone: true }, window: { PushManager() {}, matchMedia: () => ({ matches: false }) } }
  assert.equal(isStandalone(iosApp), true)
  assert.deepEqual(getPushSupport(iosApp), { supported: true })

  // display-mode: standalone（標準寫法）
  const iosMq = { ...iosApp, navigator: { ...iosApp.navigator, standalone: undefined }, window: { PushManager() {}, matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }) } }
  assert.deepEqual(getPushSupport(iosMq), { supported: true })
})

test('支援判斷：iPadOS 以桌面 Safari 的 UA（MacIntel 加觸控點）自稱 Mac 時，也視為 iOS', () => {
  const { env } = makeEnv()
  const ipad = { ...env, navigator: { ...env.navigator, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 } }
  assert.equal(isIos(ipad), true)
  assert.equal(getPushSupport(ipad).reason, 'ios-needs-standalone')
  // 真正的 Mac（沒有觸控點）不是 iOS
  const mac = { ...ipad, navigator: { ...ipad.navigator, maxTouchPoints: 0 } }
  assert.equal(isIos(mac), false)
  assert.deepEqual(getPushSupport(mac), { supported: true })
})

// ── service worker 註冊 ───────────────────────────────────────────────────────

test('registerServiceWorker：註冊 /sw.js（範圍 /）並等到 ready；不支援時拋 PushError', async () => {
  const { env, log } = makeEnv()
  const reg = await registerServiceWorker(env)
  assert.ok(reg.pushManager)
  assert.deepEqual(log, ['register /sw.js /'])
  await assert.rejects(registerServiceWorker({ ...env, navigator: {} }), (e) => e instanceof PushError && e.code === 'unsupported')
})

// ── 訂閱流程 ─────────────────────────────────────────────────────────────────

test('subscribePush：第一個動作是請求權限（同步發出），之後依序註冊 worker、取公鑰、訂閱、送到代理服務', async () => {
  const { env, log, calls } = makeEnv()
  const p = subscribePush(SERVICE, BEARER, { env })
  // 還沒有任何 await 回來之前，requestPermission 就已經被呼叫（保持在使用者操作的呼叫堆疊內）
  assert.deepEqual(log, ['requestPermission'])
  const out = await p
  assert.deepEqual(out, { created: true })
  assert.deepEqual(log, [
    'requestPermission',
    'register /sw.js /',
    'fetch GET /console/push/vapid-public-key',
    'getSubscription',
    'subscribe',
    'fetch POST /console/push/subscribe',
  ])
  assert.equal(calls.subscribe[0].userVisibleOnly, true)
  assert.deepEqual(Array.from(calls.subscribe[0].applicationServerKey), Array.from(VAPID_BYTES))
  const post = calls.fetch[1]
  assert.equal(post.url, `${SERVICE}/console/push/subscribe`)
  assert.equal(post.init.headers.Authorization, `Bearer ${BEARER}`)
  assert.equal(post.init.headers['Content-Type'], 'application/json')
  assert.equal(post.init.credentials, 'omit')
  assert.deepEqual(JSON.parse(post.init.body), { endpoint: ENDPOINT, keys: { p256dh: 'P', auth: 'A' } })
})

test('subscribePush：預先取得的 VAPID 公鑰不再向代理服務查詢；代理服務網址的路徑會被忽略（只用 origin）', async () => {
  const { env, log } = makeEnv()
  await subscribePush(`${SERVICE}/some/path/`, BEARER, { env, vapidPublicKey: VAPID })
  assert.deepEqual(log.filter((l) => l.startsWith('fetch')), ['fetch POST /console/push/subscribe'])
})

test('subscribePush：權限被拒絕或被忽略時，不訂閱也不呼叫代理服務', async () => {
  for (const [result, code] of [['denied', 'permission-denied'], ['default', 'permission-dismissed']]) {
    const { env, log } = makeEnv({ requestResult: result })
    await assert.rejects(subscribePush(SERVICE, BEARER, { env }), (e) => e instanceof PushError && e.code === code)
    assert.deepEqual(log, ['requestPermission'])
  }
})

test('subscribePush：環境不支援時直接拋錯，連權限都不問', async () => {
  const { env, log } = makeEnv()
  const iosTab = { ...env, navigator: { ...env.navigator, userAgent: IPHONE_UA, platform: 'iPhone' }, window: { matchMedia: () => ({ matches: false }) } }
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: iosTab }), (e) => e instanceof PushError && e.code === 'unsupported' && /ios-needs-standalone/.test(e.message))
  assert.deepEqual(log, [])
})

test('subscribePush：已有相同 VAPID 金鑰的訂閱就重用（created: false），不重新訂閱；仍會再送一次到代理服務', async () => {
  const h = makeEnv()
  h.setCurrent(h.makeSub())
  const out = await subscribePush(SERVICE, BEARER, { env: h.env, vapidPublicKey: VAPID })
  assert.deepEqual(out, { created: false })
  assert.ok(!h.log.includes('subscribe'))
  assert.ok(h.log.includes('fetch POST /console/push/subscribe'))
})

test('subscribePush：VAPID 金鑰換過時，撤銷舊訂閱並重新訂閱', async () => {
  const h = makeEnv()
  const oldKey = Uint8Array.from([0x04, ...Array.from({ length: 64 }, (_, i) => (i + 100) & 0xff)])
  h.setCurrent(h.makeSub(ENDPOINT, oldKey))
  const out = await subscribePush(SERVICE, BEARER, { env: h.env, vapidPublicKey: VAPID })
  assert.deepEqual(out, { created: true })
  const iUnsub = h.log.indexOf('sub.unsubscribe')
  const iSub = h.log.indexOf('subscribe')
  assert.ok(iUnsub >= 0 && iUnsub < iSub, '先撤銷舊的，再訂閱新的')
})

test('subscribePush：代理服務拒絕時，撤回這次新建的瀏覽器訂閱；401 對應 unauthorized', async () => {
  const h = makeEnv({ serverStatus: { '/console/push/subscribe': 401 } })
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h.env, vapidPublicKey: VAPID }), (e) => e instanceof PushError && e.code === 'unauthorized' && e.status === 401)
  assert.equal(h.calls.unsubscribed, 1, '新建的訂閱被撤回')

  const h2 = makeEnv({ serverStatus: { '/console/push/subscribe': 409 } })
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h2.env, vapidPublicKey: VAPID }), (e) => e instanceof PushError && e.code === 'server-rejected' && e.status === 409)
  assert.equal(h2.calls.unsubscribed, 1)

  // 重用的既有訂閱不會因為代理服務暫時失敗而被撤銷
  const h3 = makeEnv({ serverStatus: { '/console/push/subscribe': 500 } })
  h3.setCurrent(h3.makeSub())
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h3.env, vapidPublicKey: VAPID }))
  assert.equal(h3.calls.unsubscribed, 0)
})

test('subscribePush：公鑰格式不對、推播服務訂閱失敗、網路錯誤，各自對應明確的錯誤碼', async () => {
  const h1 = makeEnv({ vapidFromServer: 'AAAA' })
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h1.env }), (e) => e.code === 'vapid-unavailable')
  assert.ok(!h1.log.includes('subscribe'))

  const h2 = makeEnv({ subscribeFails: true })
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h2.env, vapidPublicKey: VAPID }), (e) => e.code === 'subscribe-failed')
  assert.ok(!h2.log.some((l) => l.startsWith('fetch')), '訂閱失敗就不呼叫代理服務')

  const h3 = makeEnv({ env: { fetch: async () => { throw new TypeError('Failed to fetch') } } })
  await assert.rejects(subscribePush(SERVICE, BEARER, { env: h3.env, vapidPublicKey: VAPID }), (e) => e.code === 'network')
  assert.equal(h3.calls.unsubscribed, 1)

  await assert.rejects(subscribePush('not a url', BEARER, { env: makeEnv().env, vapidPublicKey: VAPID }), (e) => e.code === 'network')
})

test('fetchVapidPublicKey：回傳公鑰；缺欄位時拋 vapid-unavailable；服務未啟用（503）時拋 server-rejected', async () => {
  const { env } = makeEnv()
  assert.equal(await fetchVapidPublicKey(SERVICE, BEARER, env), VAPID)
  const bad = { ...env, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) }
  await assert.rejects(fetchVapidPublicKey(SERVICE, BEARER, bad), (e) => e.code === 'vapid-unavailable')
  const off = { ...env, fetch: async () => ({ ok: false, status: 503, json: async () => ({ error: 'push_disabled' }) }) }
  await assert.rejects(fetchVapidPublicKey(SERVICE, BEARER, off), (e) => e.code === 'server-rejected' && /push_disabled/.test(e.message))
})

// ── 取消訂閱與狀態 ───────────────────────────────────────────────────────────

test('unsubscribePush：先通知代理服務，再撤銷瀏覽器訂閱', async () => {
  const h = makeEnv()
  h.setCurrent(h.makeSub())
  const out = await unsubscribePush(SERVICE, BEARER, h.env)
  assert.deepEqual(out, { unsubscribed: true, serverNotified: true, serverRemoved: true })
  const iFetch = h.log.indexOf('fetch POST /console/push/unsubscribe')
  const iUnsub = h.log.indexOf('sub.unsubscribe')
  assert.ok(iFetch >= 0 && iFetch < iUnsub)
  assert.deepEqual(JSON.parse(h.calls.fetch[0].init.body), { endpoint: ENDPOINT })
  assert.equal(h.calls.fetch[0].init.headers.Authorization, `Bearer ${BEARER}`)
})

test('unsubscribePush：代理服務那端失敗（登入過期）時仍撤銷瀏覽器訂閱，並回報 serverNotified: false', async () => {
  const h = makeEnv({ serverStatus: { '/console/push/unsubscribe': 401 } })
  h.setCurrent(h.makeSub())
  assert.deepEqual(await unsubscribePush(SERVICE, BEARER, h.env), { unsubscribed: true, serverNotified: false, serverRemoved: false })
  assert.equal(h.calls.unsubscribed, 1)
})

test('unsubscribePush：沒有訂閱或沒有註冊過 worker 時什麼都不做；不支援的環境回傳 false', async () => {
  const h = makeEnv()
  const none = { unsubscribed: false, serverNotified: false, serverRemoved: false }
  assert.deepEqual(await unsubscribePush(SERVICE, BEARER, h.env), none)
  assert.equal(h.calls.fetch.length, 0)
  const h2 = makeEnv({ noRegistration: true })
  assert.deepEqual(await unsubscribePush(SERVICE, BEARER, h2.env), none)
  assert.deepEqual(await unsubscribePush(SERVICE, BEARER, { ...h.env, isSecureContext: false }), none)
})

test('unsubscribePush：代理服務回 removed:false（這個裝置不在目前帳戶名下）時，如實回報 serverRemoved: false，不當成已刪除', async () => {
  const h = makeEnv({ removed: false })
  h.setCurrent(h.makeSub())
  assert.deepEqual(await unsubscribePush(SERVICE, BEARER, h.env), { unsubscribed: true, serverNotified: true, serverRemoved: false })
})

// ── 換帳戶（同一個裝置，A 登出、B 登入）─────────────────────────────────────

test('releasePushSubscription：登出時通知代理服務刪除這個 endpoint（用 A 的權杖），瀏覽器的訂閱保留', async () => {
  const h = makeEnv()
  h.setCurrent(h.makeSub())
  const out = await releasePushSubscription(SERVICE, 'token-of-A', h.env)
  assert.deepEqual(out, { serverReleased: true, browserRevoked: false })
  assert.equal(h.calls.fetch.length, 1)
  assert.equal(new URL(h.calls.fetch[0].url).pathname, '/console/push/unsubscribe')
  assert.equal(h.calls.fetch[0].init.headers.Authorization, 'Bearer token-of-A')
  assert.deepEqual(JSON.parse(h.calls.fetch[0].init.body), { endpoint: ENDPOINT })
  assert.equal(h.calls.unsubscribed, 0, '瀏覽器的訂閱保留：同一個人再登入時由 adopt 重新登記，不必重新開啟')
})

test('releasePushSubscription：代理服務那端失敗（登入已過期、斷線）時改撤銷瀏覽器的訂閱，讓代理服務之後收到 410 自行清掉；不拋錯', async () => {
  const h = makeEnv({ serverStatus: { '/console/push/unsubscribe': 401 } })
  h.setCurrent(h.makeSub())
  assert.deepEqual(await releasePushSubscription(SERVICE, BEARER, h.env), { serverReleased: false, browserRevoked: true })
  assert.equal(h.calls.unsubscribed, 1)

  const h2 = makeEnv({ env: { fetch: async () => { throw new TypeError('Failed to fetch') } } })
  h2.setCurrent(h2.makeSub())
  assert.deepEqual(await releasePushSubscription(SERVICE, BEARER, h2.env), { serverReleased: false, browserRevoked: true })
})

test('releasePushSubscription：沒有訂閱、不支援的環境什麼都不做，也不拋錯', async () => {
  const h = makeEnv()
  assert.deepEqual(await releasePushSubscription(SERVICE, BEARER, h.env), { serverReleased: false, browserRevoked: false })
  assert.equal(h.calls.fetch.length, 0)
  assert.deepEqual(await releasePushSubscription(SERVICE, BEARER, { ...h.env, isSecureContext: false }), { serverReleased: false, browserRevoked: false })
})

test('adoptPushSubscription：登入後把瀏覽器已有的訂閱重新登記到目前帳戶（B 的權杖），不問權限、不新建訂閱', async () => {
  const h = makeEnv()
  h.setCurrent(h.makeSub())
  const out = await adoptPushSubscription(SERVICE, 'token-of-B', h.env)
  assert.deepEqual(out, { result: 'adopted' })
  assert.ok(!h.log.includes('requestPermission'))
  assert.ok(!h.log.includes('subscribe'))
  const post = h.calls.fetch.find((c) => new URL(c.url).pathname === '/console/push/subscribe')
  assert.ok(post, '一定要送出 subscribe：代理服務對已存在的 endpoint 是改綁到呼叫者')
  assert.equal(post.init.headers.Authorization, 'Bearer token-of-B')
  assert.deepEqual(JSON.parse(post.init.body), { endpoint: ENDPOINT, keys: { p256dh: 'P', auth: 'A' } })
})

test('adoptPushSubscription：沒有訂閱就什麼都不做；VAPID 金鑰換過的舊訂閱撤銷並回報 stale；代理服務拒絕時拋錯', async () => {
  const h = makeEnv()
  assert.deepEqual(await adoptPushSubscription(SERVICE, BEARER, h.env), { result: 'none' })
  assert.equal(h.calls.fetch.length, 0)

  const oldKey = Uint8Array.from([0x04, ...Array.from({ length: 64 }, (_, i) => (i + 100) & 0xff)])
  const h2 = makeEnv()
  h2.setCurrent(h2.makeSub(ENDPOINT, oldKey))
  assert.deepEqual(await adoptPushSubscription(SERVICE, BEARER, h2.env), { result: 'stale' })
  assert.equal(h2.calls.unsubscribed, 1)
  assert.ok(!h2.calls.fetch.some((c) => new URL(c.url).pathname === '/console/push/subscribe'))

  const h3 = makeEnv({ serverStatus: { '/console/push/subscribe': 401 } })
  h3.setCurrent(h3.makeSub())
  await assert.rejects(adoptPushSubscription(SERVICE, BEARER, h3.env), (e) => e instanceof PushError && e.code === 'unauthorized')
  assert.equal(h3.calls.unsubscribed, 0, '登記失敗不撤銷瀏覽器的訂閱')
})

test('adoptPushSubscriptionOnce：同一個權杖只送一次請求；失敗不記住，可以重試', async () => {
  resetAdoptionsForTest()
  const h = makeEnv()
  h.setCurrent(h.makeSub())
  const [a, b] = await Promise.all([adoptPushSubscriptionOnce(SERVICE, 'tok-1', h.env), adoptPushSubscriptionOnce(SERVICE, 'tok-1', h.env)])
  assert.deepEqual([a, b], [{ result: 'adopted' }, { result: 'adopted' }])
  await adoptPushSubscriptionOnce(SERVICE, 'tok-1', h.env)
  const posts = () => h.calls.fetch.filter((c) => new URL(c.url).pathname === '/console/push/subscribe').length
  assert.equal(posts(), 1)
  await adoptPushSubscriptionOnce(SERVICE, 'tok-2', h.env)
  assert.equal(posts(), 2, '換一個權杖（換帳戶）會重新登記')

  resetAdoptionsForTest()
  const bad = makeEnv({ serverStatus: { '/console/push/subscribe': 500 } })
  bad.setCurrent(bad.makeSub())
  await assert.rejects(adoptPushSubscriptionOnce(SERVICE, 'tok-3', bad.env))
  await assert.rejects(adoptPushSubscriptionOnce(SERVICE, 'tok-3', bad.env))
  assert.equal(bad.calls.fetch.filter((c) => new URL(c.url).pathname === '/console/push/subscribe').length, 2, '失敗後下次呼叫會重試')
  resetAdoptionsForTest()
})

test('getPushState：不支援時帶原因；支援時回報權限與是否已訂閱；沒註冊過 worker 不會卡住', async () => {
  const h = makeEnv({ permission: 'granted' })
  assert.deepEqual(await getPushState(h.env), { supported: true, permission: 'granted', subscribed: false })
  h.setCurrent(h.makeSub())
  assert.deepEqual(await getPushState(h.env), { supported: true, permission: 'granted', subscribed: true })
  assert.deepEqual(await getPushState({ ...h.env, isSecureContext: false }), { supported: false, reason: 'insecure-context', permission: 'granted', subscribed: false })
  assert.deepEqual(await getPushState({ ...h.env, Notification: undefined }), { supported: false, reason: 'no-notification', permission: 'unsupported', subscribed: false })
  const none = makeEnv({ noRegistration: true, permission: 'default' })
  assert.deepEqual(await getPushState(none.env), { supported: true, permission: 'default', subscribed: false })
})

// ── public/sw.js ─────────────────────────────────────────────────────────────

/** 在 vm 裡載入 sw.js，回傳註冊的監聽器與假的 self */
function loadSw({ language = 'zh-TW', clients = [], openWindow = true, origin = 'https://console.example.com' } = {}) {
  const listeners = {}
  const shown = []
  const opened = []
  const self = {
    navigator: { language },
    location: { origin },
    registration: { showNotification: async (title, options) => void shown.push({ title, options }) },
    clients: {
      claim: async () => {},
      matchAll: async () => clients,
      ...(openWindow ? { openWindow: async (url) => void opened.push(url) } : {}),
    },
    skipWaiting: () => {},
    addEventListener: (type, fn) => {
      listeners[type] = fn
    },
  }
  const code = fs.readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')
  vm.runInNewContext(code, { self, URL, String }, { filename: 'sw.js' })
  return { listeners, shown, opened, self }
}

/** 模擬 ExtendableEvent：收集 waitUntil 的 promise */
function makeEvent(extra = {}) {
  const waits = []
  return { waits, waitUntil: (p) => waits.push(p), ...extra }
}

test('sw.js：只監聽 install、activate、push、notificationclick，沒有 fetch 監聽也不使用 Cache Storage', () => {
  const { listeners } = loadSw()
  assert.deepEqual(Object.keys(listeners).sort(), ['activate', 'install', 'notificationclick', 'push'])
  const src = fs.readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.doesNotMatch(src, /\bcaches\b|\bfetch\b|\bcache\./)
})

test('sw.js：push 顯示固定文字的通知，不讀 event.data，不含金額或內容', async () => {
  for (const [language, title] of [['zh-TW', '有新的待簽付款'], ['zh', '有新的待簽付款'], ['en-US', 'New payment awaiting your signature'], ['ja', 'New payment awaiting your signature']]) {
    const sw = loadSw({ language })
    let touched = false
    const ev = makeEvent()
    Object.defineProperty(ev, 'data', {
      get() {
        touched = true
        return { text: () => 'amount=123 USDC provider=0xabc' }
      },
    })
    sw.listeners.push(ev)
    await Promise.all(ev.waits)
    assert.equal(touched, false, '不得讀取 push 的資料')
    assert.equal(sw.shown.length, 1, '每個 push 必須顯示一則通知（Safari 不支援靜默推播）')
    assert.equal(sw.shown[0].title, title)
    const o = sw.shown[0].options
    assert.equal(o.tag, 'x402-pending-approval')
    assert.equal(o.renotify, true)
    assert.equal(JSON.stringify(o.data), JSON.stringify({ url: '/approvals' }))
    assert.doesNotMatch(`${sw.shown[0].title} ${o.body}`.replaceAll('Settle402', ''), /USDC|0x|amount|\d/)
  }
})

test('sw.js：點擊通知時，沒有分頁就開啟 /approvals，並關閉通知', async () => {
  const sw = loadSw({ clients: [] })
  let closed = false
  const ev = makeEvent({ notification: { close: () => (closed = true) } })
  sw.listeners.notificationclick(ev)
  await Promise.all(ev.waits)
  assert.equal(closed, true)
  assert.deepEqual(sw.opened, ['/approvals'])
})

test('sw.js：點擊通知時，已有主控台分頁就聚焦它並通知頁面前往 /approvals，不另開視窗', async () => {
  const msgs = []
  let focused = 0
  const client = { url: 'https://console.example.com/dashboard', focus: async () => void focused++, postMessage: (m) => msgs.push(m) }
  const sw = loadSw({ clients: [client] })
  const ev = makeEvent({ notification: { close() {} } })
  sw.listeners.notificationclick(ev)
  await Promise.all(ev.waits)
  assert.equal(focused, 1)
  // sw.js 在 vm 的另一個 realm 建立物件，原型不同，改以 JSON 比較
  assert.equal(JSON.stringify(msgs), JSON.stringify([{ type: 'x402-push-click', url: '/approvals' }]))
  assert.deepEqual(sw.opened, [])
})

test('sw.js：多個分頁時優先聚焦已在 /approvals 的那個；其他 origin 的視窗不算', async () => {
  const log = []
  const mk = (name, url) => ({ url, focus: async () => void log.push(`focus ${name}`), postMessage: () => log.push(`msg ${name}`) })
  const sw = loadSw({ clients: [mk('other', 'https://evil.example.com/approvals'), mk('dash', 'https://console.example.com/dashboard'), mk('appr', 'https://console.example.com/approvals?id=1')] })
  const ev = makeEvent({ notification: { close() {} } })
  sw.listeners.notificationclick(ev)
  await Promise.all(ev.waits)
  assert.deepEqual(log, ['focus appr', 'msg appr'])

  // 只有別的 origin 的視窗：視為沒有分頁，開新視窗
  const sw2 = loadSw({ clients: [mk('other', 'https://evil.example.com/')] })
  const ev2 = makeEvent({ notification: { close() {} } })
  sw2.listeners.notificationclick(ev2)
  await Promise.all(ev2.waits)
  assert.deepEqual(sw2.opened, ['/approvals'])
})

test('sw.js：聚焦失敗時改開新視窗', async () => {
  const client = { url: 'https://console.example.com/dashboard', focus: async () => { throw new Error('gone') }, postMessage() {} }
  const sw = loadSw({ clients: [client] })
  const ev = makeEvent({ notification: { close() {} } })
  sw.listeners.notificationclick(ev)
  await Promise.all(ev.waits)
  assert.deepEqual(sw.opened, ['/approvals'])
})

/** 點擊通知，回傳 { opened, msgs, focused }；clients 預設沒有分頁 */
async function click(data, { clients = [], origin = 'https://console.example.com' } = {}) {
  const sw = loadSw({ clients, origin })
  const ev = makeEvent({ notification: { close() {}, data } })
  sw.listeners.notificationclick(ev)
  await Promise.all(ev.waits)
  return sw
}

test('sw.js：通知的 data 有合法的 requestId 時，開啟 /approvals?id=…（沒有分頁）', async () => {
  assert.deepEqual((await click({ requestId: 'abcDEF_123-xyz', url: '/approvals' })).opened, ['/approvals?id=abcDEF_123-xyz'])
  // 有 requestId 時以它為準，不採用 url 裡的 id
  assert.deepEqual((await click({ requestId: 'good', url: '/approvals?id=other' })).opened, ['/approvals?id=good'])
  // url 裡帶合法的 id 也可以
  assert.deepEqual((await click({ url: '/approvals?id=req_9' })).opened, ['/approvals?id=req_9'])
})

test('sw.js：沒有 id（空 body 推播）或 data 不合格時，開啟 /approvals', async () => {
  for (const data of [undefined, null, {}, { url: '/approvals' }, { requestId: '' }, 'x', 42, { requestId: 5 }]) {
    assert.deepEqual((await click(data)).opened, ['/approvals'], JSON.stringify(data))
  }
})

test('sw.js：只允許同源的 /approvals 路徑；外部網址、協定相對網址、其他路徑、不合法的 id 一律退回 /approvals', async () => {
  const bad = [
    { url: 'https://evil.example.com/approvals' },
    { url: 'https://console.example.com/approvals' }, // 絕對網址即使同源也不收：只接受路徑
    { url: '//evil.example.com/approvals' },
    { url: '/\\evil.example.com/approvals' },
    { url: '\\\\evil.example.com' },
    { url: 'javascript:alert(1)' },
    { url: 'data:text/html,hi' },
    { url: '/dashboard' },
    { url: '/approvalsx' },
    { url: '/approvals/../dashboard' },
    { url: '/approvals?id=a b' },
    { url: '/approvals?id=../x' },
    { url: '/approvals?id=' + 'a'.repeat(101) },
    { url: '/approvals?id=ok&next=https://evil.example.com' },
    { url: '/approvals\n/x' },
    { url: '/approvals#frag' },
    { requestId: 'has space' },
    { requestId: '../x' },
    { requestId: 'a'.repeat(101) },
    { requestId: 'a/b' },
  ]
  for (const data of bad) {
    const sw = await click(data)
    assert.equal(sw.opened.length, 1, JSON.stringify(data))
    // 不會是外部網址；可以是 /approvals（已清掉查詢字串與 fragment）
    assert.match(sw.opened[0], /^\/approvals(\?id=[A-Za-z0-9_-]{1,100})?$/, JSON.stringify(data))
    assert.ok(!sw.opened[0].includes('evil'), JSON.stringify(data))
  }
  // 查詢字串只保留合法的 id，其他參數丟掉
  assert.deepEqual((await click({ url: '/approvals?id=ok&next=https://evil.example.com' })).opened, ['/approvals?id=ok'])
})

test('sw.js：已有分頁時用 postMessage 帶上目標（含 id），已在 /approvals 的分頁優先；不另開視窗', async () => {
  const msgs = []
  const mk = (url) => ({ url, focus: async () => {}, postMessage: (m) => msgs.push(JSON.stringify(m)) })
  const sw = await click({ requestId: 'req_42' }, { clients: [mk('https://console.example.com/dashboard')] })
  assert.deepEqual(msgs, [JSON.stringify({ type: 'x402-push-click', url: '/approvals?id=req_42' })])
  assert.deepEqual(sw.opened, [])
  // 沒有 id：訊息帶 /approvals
  msgs.length = 0
  await click(undefined, { clients: [mk('https://console.example.com/credentials')] })
  assert.deepEqual(msgs, [JSON.stringify({ type: 'x402-push-click', url: '/approvals' })])
  // 惡意的 url 不會被轉給頁面
  msgs.length = 0
  await click({ url: 'https://evil.example.com/x' }, { clients: [mk('https://console.example.com/credentials')] })
  assert.deepEqual(msgs, [JSON.stringify({ type: 'x402-push-click', url: '/approvals' })])
})

test('pushClickTarget（頁面端）：只接受 sw 的點擊訊息，且只回傳 /approvals（?id=）路徑', () => {
  assert.equal(pushClickTarget({ type: PUSH_CLICK_MESSAGE, url: '/approvals' }), '/approvals')
  assert.equal(pushClickTarget({ type: PUSH_CLICK_MESSAGE, url: '/approvals?id=req_1' }), '/approvals?id=req_1')
  assert.equal(pushClickTarget({ type: PUSH_CLICK_MESSAGE, url: '/approvals?id=req_1&x=2' }), '/approvals?id=req_1')
  assert.equal(pushClickTarget({ type: PUSH_CLICK_MESSAGE, url: '/approvals?id=bad id' }), '/approvals')
  for (const bad of [
    null,
    undefined,
    'x',
    {},
    { type: 'other', url: '/approvals' },
    { type: PUSH_CLICK_MESSAGE },
    { type: PUSH_CLICK_MESSAGE, url: 5 },
    { type: PUSH_CLICK_MESSAGE, url: '' },
    { type: PUSH_CLICK_MESSAGE, url: 'https://evil.example.com/approvals' },
    { type: PUSH_CLICK_MESSAGE, url: '//evil.example.com/approvals' },
    { type: PUSH_CLICK_MESSAGE, url: '/\\evil.example.com' },
    { type: PUSH_CLICK_MESSAGE, url: 'javascript:alert(1)' },
    { type: PUSH_CLICK_MESSAGE, url: '/dashboard' },
    { type: PUSH_CLICK_MESSAGE, url: '/approvals/../dashboard' },
    { type: PUSH_CLICK_MESSAGE, url: '/approvalsx' },
  ]) {
    assert.equal(pushClickTarget(bad), null, JSON.stringify(bad))
  }
})

test('layout：metadata 有 apple-touch-icon 與 appleWebApp，viewport 有 themeColor；圖示檔存在且是 180x180', () => {
  const src = fs.readFileSync(new URL('../../index_html/layout.tsx', import.meta.url), 'utf8')
  assert.match(src, /icons:\s*\{[\s\S]*apple:[\s\S]*\/apple-touch-icon\.png/)
  assert.match(src, /appleWebApp:\s*\{[\s\S]*capable:\s*true[\s\S]*title:\s*'Settle402'[\s\S]*statusBarStyle:/)
  assert.match(src, /export const viewport: Viewport = \{[\s\S]*themeColor:\s*'#FA8112'/)
  // themeColor 放在 metadata 在 Next 14 會有建置警告：不得出現在 metadata 物件裡
  const meta = src
    .slice(src.indexOf('export const metadata'), src.indexOf('export const viewport'))
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.doesNotMatch(meta, /themeColor/)
  const app = fs.readFileSync(new URL('../../app/layout.tsx', import.meta.url), 'utf8')
  assert.match(app, /export \{ metadata, viewport \}/)
  const apple = fs.readFileSync(new URL('../../public/apple-touch-icon.png', import.meta.url))
  assert.equal(apple.readUInt32BE(16), 180)
  assert.equal(apple.readUInt32BE(20), 180)
})

test('manifest：display standalone、有 192 與 512 圖示（含 maskable），圖示檔存在', async () => {
  const mod = await import('../../app/manifest.ts')
  const m = mod.default()
  assert.equal(m.display, 'standalone')
  assert.ok(m.name && m.short_name && m.start_url?.startsWith('/'))
  const sizes = m.icons.map((i) => `${i.sizes}:${i.purpose}`)
  assert.ok(sizes.includes('192x192:any') && sizes.includes('512x512:any') && sizes.includes('512x512:maskable'))
  for (const icon of m.icons) {
    const file = new URL(`../../public${icon.src}`, import.meta.url)
    const buf = fs.readFileSync(file)
    assert.deepEqual(Array.from(buf.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${icon.src} 是 PNG`)
    assert.equal(buf.readUInt32BE(16), Number(icon.sizes.split('x')[0]), `${icon.src} 的寬度與宣告一致`)
  }
  const apple = fs.readFileSync(new URL('../../public/apple-touch-icon.png', import.meta.url))
  assert.equal(apple.readUInt32BE(16), 180)
})
