import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { describePushError, describeUnsupportedReason, isPushDisabledError, permissionLabel, pushCardView } from '../agent-push-ui.ts'
import { setCurrentLang } from '../i18n.ts'
import { PushError, fetchVapidPublicKey, getPushState, uint8ArrayToUrlBase64 } from '../push.ts'

after(() => setCurrentLang('zh-TW'))

const CJK = /[㐀-鿿]/
const state = (over = {}) => ({ supported: true, permission: 'default', subscribed: false, ...over })

test('pushCardView：依支援、登入、服務是否啟用、權限與訂閱狀態決定畫面', () => {
  const view = (input) => pushCardView({ signedIn: true, state: state(), serviceDisabled: false, ...input })
  assert.deepEqual(view({ state: null }), { kind: 'loading' })
  assert.deepEqual(view({}), { kind: 'off' })
  assert.deepEqual(view({ signedIn: false }), { kind: 'signed-out' })
  assert.deepEqual(view({ state: state({ subscribed: true }) }), { kind: 'on', serviceDisabled: false })
  assert.deepEqual(view({ state: state({ permission: 'denied' }) }), { kind: 'permission-denied' })
  assert.deepEqual(view({ serviceDisabled: true }), { kind: 'service-disabled' })
  // 已訂閱時，即使服務現在停用推播，仍要能關閉這個瀏覽器的訂閱
  assert.deepEqual(view({ state: state({ subscribed: true }), serviceDisabled: true }), { kind: 'on', serviceDisabled: true })
  // 不支援：不論有沒有登入都先說明原因（iOS 的 Safari 分頁要提示加入主畫面）
  for (const signedIn of [true, false]) {
    assert.deepEqual(view({ signedIn, state: { supported: false, reason: 'ios-needs-standalone', permission: 'unsupported', subscribed: false } }), {
      kind: 'unsupported',
      reason: 'ios-needs-standalone',
      needsHomeScreen: true,
    })
    assert.deepEqual(view({ signedIn, state: { supported: false, reason: 'no-push-manager', permission: 'default', subscribed: false } }), { kind: 'unsupported', reason: 'no-push-manager', needsHomeScreen: false })
  }
})

test('不支援的原因：每一種都有說明，iOS 的說明要提到主畫面；英文不含中文', () => {
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    const seen = new Set()
    for (const reason of ['insecure-context', 'no-service-worker', 'ios-needs-standalone', 'no-push-manager', 'no-notification']) {
      const text = describeUnsupportedReason(reason)
      assert.ok(text.length > 0)
      assert.ok(!seen.has(text), '各原因的說明不可重複')
      seen.add(text)
      if (lang === 'en') assert.ok(!CJK.test(text), text)
    }
  }
  setCurrentLang('zh-TW')
  assert.match(describeUnsupportedReason('ios-needs-standalone'), /主畫面/)
  setCurrentLang('en')
  assert.match(describeUnsupportedReason('ios-needs-standalone'), /Home Screen/i)
  setCurrentLang('zh-TW')
})

test('服務回 503 push_disabled：顯示「服務未啟用推播」（zh-TW），英文同義', async () => {
  // 經過 push.ts 的真實路徑：伺服器回 { error: 'push_disabled' }（Backend/agent-service/src/push/routes.js 的 requireEnabled）
  const env = {
    fetch: async () => ({ ok: false, status: 503, json: async () => ({ error: 'push_disabled', error_description: '這個服務沒有啟用 Web Push' }) }),
  }
  let caught = null
  try {
    await fetchVapidPublicKey('https://agent.example.com', 'x402c_tok', env)
  } catch (e) {
    caught = e
  }
  assert.ok(caught instanceof PushError)
  assert.equal(caught.code, 'server-rejected')
  assert.equal(caught.status, 503)
  assert.equal(caught.serverCode, 'push_disabled')
  assert.equal(isPushDisabledError(caught), true)
  setCurrentLang('zh-TW')
  assert.equal(describePushError(caught), '服務未啟用推播。')
  setCurrentLang('en')
  assert.equal(describePushError(caught), 'The service has not enabled push notifications.')
  setCurrentLang('zh-TW')
  // 只有 503 沒有錯誤碼（例如前面的反向代理）也視為未啟用；其他 5xx 不是
  assert.equal(isPushDisabledError(new PushError('server-rejected', 'x', 503)), true)
  assert.equal(isPushDisabledError(new PushError('server-rejected', 'x', 500)), false)
  assert.equal(isPushDisabledError(new Error('x')), false)
})

test('開啟推播失敗的說明：每個錯誤碼都有說明，英文不含中文，不外洩伺服器的原文', () => {
  const errors = [
    ...['unsupported', 'permission-denied', 'permission-dismissed', 'vapid-unavailable', 'subscribe-failed', 'unauthorized', 'network'].map((code) => new PushError(code, '原文：不應出現在畫面')),
    new PushError('server-rejected', '原文', 409, 'subscription_limit'),
    new PushError('server-rejected', '原文', 429, 'rate_limited'),
    new PushError('server-rejected', '原文', 400, 'invalid_subscription'),
    new PushError('server-rejected', '原文', 503, 'push_disabled'),
    new PushError('server-rejected', '原文', 500),
    new Error('plain'),
  ]
  for (const lang of ['zh-TW', 'en']) {
    setCurrentLang(lang)
    for (const e of errors) {
      const text = describePushError(e)
      assert.ok(text.length > 0)
      assert.ok(!text.includes('原文'), text)
      if (lang === 'en') assert.ok(!CJK.test(text), `${e.code}/${e.serverCode}: ${text}`)
    }
  }
  setCurrentLang('zh-TW')
})

test('permissionLabel：四種權限狀態', () => {
  assert.deepEqual(['granted', 'denied', 'default', 'unsupported'].map(permissionLabel), ['已允許', '已拒絕', '尚未詢問', '不支援'])
})

test('pushCardView：這個瀏覽器有訂閱，但代理服務那端還沒登記在目前帳戶（換帳戶登入）時，不能顯示「已開啟」', () => {
  const view = (input) => pushCardView({ signedIn: true, state: state({ subscribed: true }), serviceDisabled: false, ...input })
  // 登入後正在重新登記：先顯示載入中，不把上一個帳戶的訂閱當成目前帳戶的
  assert.deepEqual(view({ binding: 'pending' }), { kind: 'loading' })
  // 登記失敗：顯示未開啟（按「開啟通知」會重新登記），而不是誤導的「已開啟」
  assert.deepEqual(view({ binding: 'failed' }), { kind: 'off' })
  assert.deepEqual(view({ binding: 'failed', state: state({ subscribed: true, permission: 'denied' }) }), { kind: 'permission-denied' })
  // 已登記（預設）：照舊
  assert.deepEqual(view({ binding: 'ok' }), { kind: 'on', serviceDisabled: false })
  assert.deepEqual(view({}), { kind: 'on', serviceDisabled: false })
  // 沒有訂閱時 binding 不影響
  assert.deepEqual(view({ state: state(), binding: 'pending' }), { kind: 'off' })
})

test('iOS 在 Safari 分頁：getPushState 回報 ios-needs-standalone，畫面要求加入主畫面；加入主畫面後才是可開啟', async () => {
  const bytes = uint8ArrayToUrlBase64(new Uint8Array(65))
  assert.equal(typeof bytes, 'string')
  const base = {
    isSecureContext: true,
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5, serviceWorker: { register: async () => ({}), ready: Promise.resolve({}), getRegistration: async () => undefined } },
    Notification: undefined,
  }
  const inTab = await getPushState({ ...base, window: { matchMedia: () => ({ matches: false }) } })
  assert.deepEqual(pushCardView({ signedIn: true, state: inTab, serviceDisabled: false }), { kind: 'unsupported', reason: 'ios-needs-standalone', needsHomeScreen: true })
  const standalone = await getPushState({
    ...base,
    navigator: { ...base.navigator, standalone: true },
    window: { PushManager: function PushManager() {}, matchMedia: () => ({ matches: true }) },
    Notification: { permission: 'default', requestPermission: async () => 'granted' },
  })
  assert.deepEqual(pushCardView({ signedIn: true, state: standalone, serviceDisabled: false }), { kind: 'off' })
})
