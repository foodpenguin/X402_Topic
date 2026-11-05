import { QueryClient, QueryObserver } from '@tanstack/react-query'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError } from '../api/errors.ts'
import { resolveProviderSelection, toDataView } from '../data-view.ts'
import {
  DISABLED_KEY,
  accountOfQueryKey,
  isAccountQueryKey,
  isStaleAccountQueryKey,
  queryKeys,
} from '../query-keys.ts'
import { MAX_RETRIES, POLL_INTERVAL_MS, pollIntervalMs, retryDelayMs, shouldRetry, META_QUERY_POLICY } from '../query-policy.ts'

const SCOPE = { chainId: 31337, vault: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD' }
const ALICE = '0x1111111111111111111111111111111111111111'
const BOB = '0x2222222222222222222222222222222222222222'

test('query key：包含 chainId、Vault（部署版本）與帳戶地址', () => {
  const key = queryKeys.userBalance(SCOPE, ALICE)
  assert.deepEqual(key, ['x402', 'account', 31337, SCOPE.vault.toLowerCase(), ALICE, 'user-balance'])
  assert.equal(key.includes(31337), true)
  assert.equal(key.includes(SCOPE.vault.toLowerCase()), true)
  assert.equal(key.includes(ALICE), true)
})

test('query key：不同帳戶、不同鏈、不同部署的鍵都不同', () => {
  const base = JSON.stringify(queryKeys.userBalance(SCOPE, ALICE))
  assert.notEqual(base, JSON.stringify(queryKeys.userBalance(SCOPE, BOB)))
  assert.notEqual(base, JSON.stringify(queryKeys.userBalance({ ...SCOPE, chainId: 84532 }, ALICE)))
  assert.notEqual(
    base,
    JSON.stringify(queryKeys.userBalance({ ...SCOPE, vault: '0x9999999999999999999999999999999999999999' }, ALICE))
  )
  // 同一帳戶的不同資料也是不同鍵
  const kinds = [
    queryKeys.userBalance(SCOPE, ALICE),
    queryKeys.userMacaroonCount(SCOPE, ALICE),
    queryKeys.providerProfile(SCOPE, ALICE),
    queryKeys.providerBalance(SCOPE, ALICE),
  ].map((key) => JSON.stringify(key))
  assert.equal(new Set(kinds).size, 4)
})

test('query key：地址與 Vault 大小寫不同視為同一把鍵', () => {
  const mixed = '0xAbCdEf1111111111111111111111111111111111'
  assert.deepEqual(queryKeys.userBalance(SCOPE, mixed), queryKeys.userBalance(SCOPE, mixed.toLowerCase()))
  assert.deepEqual(
    queryKeys.userBalance({ chainId: 31337, vault: SCOPE.vault.toLowerCase() }, ALICE),
    queryKeys.userBalance(SCOPE, ALICE)
  )
})

test('query key：providers 是公開資料，含部署範圍但不含帳戶', () => {
  const key = queryKeys.providers(SCOPE, 1, 24)
  assert.deepEqual(key, ['x402', 'public', 31337, SCOPE.vault.toLowerCase(), 'providers', 1, 24])
  assert.equal(isAccountQueryKey(key), false)
  assert.equal(isAccountQueryKey(queryKeys.meta('http://x/v1')), false)
  assert.equal(isAccountQueryKey(DISABLED_KEY), false)
})

test('切換帳戶／登出時要清除的鍵：只有「不是目前帳戶」的帳戶資料', () => {
  const aliceKey = queryKeys.userBalance(SCOPE, ALICE)
  const bobKey = queryKeys.providerBalance(SCOPE, BOB)
  assert.equal(accountOfQueryKey(aliceKey), ALICE)
  assert.equal(accountOfQueryKey(queryKeys.providers(SCOPE, 1, 24)), null)

  // 切到 Bob：Alice 的資料要清、Bob 的不可清（他的查詢此時可能已經開始）
  assert.equal(isStaleAccountQueryKey(aliceKey, BOB), true)
  assert.equal(isStaleAccountQueryKey(bobKey, BOB), false)
  assert.equal(isStaleAccountQueryKey(bobKey, BOB.toUpperCase().replace('0X', '0x')), false)
  // 登出：所有帳戶資料都清
  assert.equal(isStaleAccountQueryKey(aliceKey, null), true)
  assert.equal(isStaleAccountQueryKey(bobKey, null), true)
  // 公開資料與 meta 不受影響
  assert.equal(isStaleAccountQueryKey(queryKeys.providers(SCOPE, 1, 24), null), false)
  assert.equal(isStaleAccountQueryKey(queryKeys.meta('http://x/v1'), BOB), false)
})

test('重試：有限次數，4xx／格式錯誤／取消不重試', () => {
  const network = new ApiError({ kind: 'network' })
  assert.equal(shouldRetry(0, network), true)
  assert.equal(shouldRetry(1, network), true)
  assert.equal(shouldRetry(MAX_RETRIES, network), false)
  assert.equal(shouldRetry(99, network), false)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'http', status: 500 })), true)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'http', status: 503 })), true)

  assert.equal(shouldRetry(0, new ApiError({ kind: 'http', status: 404, code: 40402 })), false)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'http', status: 400, code: 40010 })), false)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'invalid_response' })), false)
  // 逾時已等 10 秒，不在同一次查詢內再等，交給下一次輪詢
  assert.equal(shouldRetry(0, new ApiError({ kind: 'timeout' })), false)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'aborted' })), false)
  assert.equal(shouldRetry(0, new ApiError({ kind: 'config' })), false)
  assert.equal(shouldRetry(0, new Error('unknown')), false)
})

test('重試：429 依 Retry-After 等待；等待過長則交給下一次輪詢', () => {
  const short = new ApiError({ kind: 'http', status: 429, retryAfterSec: 7 })
  assert.equal(shouldRetry(0, short), true)
  assert.equal(retryDelayMs(0, short), 7000)
  assert.equal(retryDelayMs(1, short), 7000)
  assert.equal(shouldRetry(MAX_RETRIES, short), false)

  const long = new ApiError({ kind: 'http', status: 429, retryAfterSec: 120 })
  assert.equal(shouldRetry(0, long), false)

  const noHeader = new ApiError({ kind: 'http', status: 429 })
  assert.equal(shouldRetry(0, noHeader), true)
  assert.equal(retryDelayMs(0, noHeader), 5000)
})

test('重試：其他錯誤指數退避且有上限', () => {
  const network = new ApiError({ kind: 'network' })
  assert.equal(retryDelayMs(0, network), 1000)
  assert.equal(retryDelayMs(1, network), 2000)
  assert.equal(retryDelayMs(2, network), 4000)
  assert.equal(retryDelayMs(10, network), 8000)
})

test('輪詢間隔：被限流時至少等 Retry-After', () => {
  assert.equal(POLL_INTERVAL_MS.balance, 15000)
  assert.equal(POLL_INTERVAL_MS.meta, 60000)
  assert.equal(POLL_INTERVAL_MS.providers, 60000)
  assert.equal(pollIntervalMs(15000, null), 15000)
  assert.equal(pollIntervalMs(15000, new ApiError({ kind: 'network' })), 15000)
  assert.equal(pollIntervalMs(15000, new ApiError({ kind: 'http', status: 429, retryAfterSec: 40 })), 40000)
  assert.equal(pollIntervalMs(15000, new ApiError({ kind: 'http', status: 429, retryAfterSec: 3 })), 15000)
})

test('請求預算：持續失敗時單一端點每分鐘請求數仍低於限流值 30', () => {
  const perMinute = (60000 / POLL_INTERVAL_MS.balance) * (1 + MAX_RETRIES)
  assert.ok(perMinute <= 30, `每分鐘 ${perMinute} 次`)
})

const snapshot = (overrides) => ({
  status: 'pending',
  fetchStatus: 'idle',
  data: undefined,
  error: null,
  failureReason: null,
  dataUpdatedAt: 0,
  enabled: true,
  ...overrides,
})

test('toDataView：未具備查詢條件 → idle（即使快取裡剛好有東西也不顯示）', () => {
  assert.deepEqual(toDataView(snapshot({ enabled: false })), { state: 'idle' })
  assert.deepEqual(toDataView(snapshot({ enabled: false, status: 'success', data: 1 })), { state: 'idle' })
})

test('toDataView：第一次載入 → loading；被限流時帶出原因', () => {
  assert.deepEqual(toDataView(snapshot({ fetchStatus: 'fetching' })), { state: 'loading', rateLimited: null })
  const limited = new ApiError({ kind: 'http', status: 429, retryAfterSec: 5 })
  const view = toDataView(snapshot({ fetchStatus: 'fetching', failureReason: limited }))
  assert.equal(view.state, 'loading')
  assert.equal(view.rateLimited, limited)
})

test('toDataView：合法的 0 是 ready，不是空狀態', () => {
  const view = toDataView(snapshot({ status: 'success', data: 0, dataUpdatedAt: 123 }))
  assert.deepEqual(view, { state: 'ready', data: 0, stale: false, error: null, updatedAt: 123, refreshing: false })
})

test('toDataView：沒有資料且失敗 → error，不帶任何數字', () => {
  const error = new ApiError({ kind: 'network' })
  const view = toDataView(snapshot({ status: 'error', error }))
  assert.deepEqual(view, { state: 'error', error, retrying: false })
  assert.equal('data' in view, false)
})

test('toDataView：有舊資料但更新失敗 → ready 且標示為過期', () => {
  const error = new ApiError({ kind: 'timeout' })
  const view = toDataView(snapshot({ status: 'error', data: { n: 5 }, error, dataUpdatedAt: 999, fetchStatus: 'fetching' }))
  assert.equal(view.state, 'ready')
  assert.equal(view.stale, true)
  assert.equal(view.error, error)
  assert.equal(view.updatedAt, 999)
  assert.equal(view.refreshing, true)
})

test('供應商頁：分享連結的供應商不在第一頁時直接查詢；格式錯誤顯示找不到，絕不改顯示其他供應商（FP-7）', () => {
  const listed = [ALICE, BOB]
  // 在清單中：沿用清單的大小寫
  assert.deepEqual(resolveProviderSelection(ALICE.toUpperCase().replace('0X', '0x'), listed, ALICE), { kind: 'address', address: ALICE, inList: true })
  // 不在第一頁：仍選它（由詳情直接查 /providers/{address}），不是清單第一筆
  const outside = '0x3333333333333333333333333333333333333333'
  assert.deepEqual(resolveProviderSelection(outside, listed, ALICE), { kind: 'address', address: outside, inList: false })
  // 清單還沒載入也一樣
  assert.deepEqual(resolveProviderSelection(outside, null, null), { kind: 'address', address: outside, inList: false })
  // 格式錯誤
  assert.deepEqual(resolveProviderSelection('0x12', listed, ALICE), { kind: 'not-found', requested: '0x12' })
  // 沒有 ?p= 時預設清單第一筆
  assert.deepEqual(resolveProviderSelection(null, listed, BOB), { kind: 'address', address: BOB, inList: true })
  assert.deepEqual(resolveProviderSelection('', [], null), { kind: 'none' })
})

test('META_QUERY_POLICY：/meta 出錯後，新掛載的元件不會再觸發請求（否則離線面板會無限掛載與卸載）', async () => {
  const failing = (policy) => {
    const client = new QueryClient()
    let calls = 0
    const options = {
      queryKey: ['meta'],
      queryFn: async () => {
        calls += 1
        throw new Error('down')
      },
      ...policy,
      retry: false,
    }
    return { client, options, calls: () => calls }
  }
  const mountTwice = async ({ client, options }) => {
    const first = new QueryObserver(client, options)
    const stop = first.subscribe(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const second = new QueryObserver(client, options)
    const stopSecond = second.subscribe(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const status = second.getCurrentResult().status
    stop()
    stopSecond()
    client.clear()
    return status
  }
  const fixed = failing(META_QUERY_POLICY)
  assert.equal(await mountTwice(fixed), 'error')
  assert.equal(fixed.calls(), 1)
  // 對照：預設行為正是這個問題（第二個元件掛載時又請求一次）
  const defaults = failing({ retryOnMount: true })
  await mountTwice(defaults)
  assert.equal(defaults.calls(), 2)
})
