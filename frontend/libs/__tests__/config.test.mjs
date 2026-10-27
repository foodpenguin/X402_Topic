import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError } from '../api/errors.ts'
import { parseMeta } from '../api/validate.ts'
import { chainDisplayName, getKnownChain, parseCaip2, toCaip2 } from '../chains.ts'
import { DEFAULT_API_BASE_URL, DEFAULT_CHAIN_ID, blockingIssues, parseAppConfig } from '../config.ts'
import { deriveEnvironment } from '../environment.ts'

const dev = { isProduction: false }
const prod = { isProduction: true }
const VAULT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'

const meta = (overrides = {}) =>
  parseMeta({
    protocolVersion: 'v3',
    chainId: 31337,
    caip2: 'eip155:31337',
    deployment: { deployBlock: 0, contracts: { vault: VAULT } },
    usdcDecimals: 6,
    params: {},
    indexer: { status: 'synced' },
    serverTime: 1790000000,
    ...overrides,
  })

test('設定：完整且合法', () => {
  const config = parseAppConfig(
    { apiBaseUrl: 'http://localhost:3001/v1/', chainId: '31337', privyAppId: 'app-id' },
    prod
  )
  assert.equal(config.apiBaseUrl, 'http://localhost:3001/v1')
  assert.equal(config.expectedChainId, 31337)
  assert.equal(config.privyAppId, 'app-id')
  assert.deepEqual(config.issues, [])
})

test('設定：未設定 chainId 時預設 Base Sepolia 84532', () => {
  const config = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, privyAppId: 'x' }, prod)
  assert.equal(DEFAULT_CHAIN_ID, 84532)
  assert.equal(config.expectedChainId, 84532)
  assert.equal(config.expectedChainIdIsDefault, true)
})

test('設定：漏掉 API 位址 — 開發模式用預設值，正式建置為阻擋性錯誤', () => {
  const development = parseAppConfig({ privyAppId: 'x' }, dev)
  assert.equal(development.apiBaseUrl, 'http://localhost:3001/v1')
  assert.equal(development.apiBaseUrlIsDefault, true)
  assert.equal(blockingIssues(development).length, 0)

  const production = parseAppConfig({ apiBaseUrl: '  ', privyAppId: 'x' }, prod)
  assert.equal(production.apiBaseUrl, null)
  assert.equal(blockingIssues(production)[0].key, 'NEXT_PUBLIC_API_BASE_URL')
})

test('設定：API 位址不合法或夾帶帳密／查詢字串 → 錯誤', () => {
  for (const bad of ['localhost:3001/v1', 'ftp://x/v1', 'not a url', 'http://u:p@host/v1', 'http://host/v1?x=1']) {
    const config = parseAppConfig({ apiBaseUrl: bad, privyAppId: 'x' }, dev)
    assert.equal(config.apiBaseUrl, null, bad)
    assert.equal(blockingIssues(config).length, 1, bad)
  }
})

test('設定：API 位址漏掉 /v1 → 可用但有警告', () => {
  const config = parseAppConfig({ apiBaseUrl: 'http://localhost:3001', privyAppId: 'x' }, dev)
  assert.equal(config.apiBaseUrl, 'http://localhost:3001')
  assert.equal(blockingIssues(config).length, 0)
  const warning = config.issues.find((issue) => issue.key === 'NEXT_PUBLIC_API_BASE_URL')
  assert.equal(warning?.level, 'warning')
  assert.match(warning.message, /\/v1/)
})

test('設定：chainId 不合法 → 錯誤', () => {
  for (const bad of ['abc', '0', '-1', '1.5', '0x14a34', '84532 ; rm']) {
    const config = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, chainId: bad, privyAppId: 'x' }, dev)
    assert.equal(config.expectedChainId, null, bad)
    assert.equal(blockingIssues(config)[0].key, 'NEXT_PUBLIC_CHAIN_ID', bad)
  }
})

test('設定：未設定 Privy App ID 只停用登入（警告），不阻擋公開資料', () => {
  const config = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL }, prod)
  assert.equal(config.privyAppId, null)
  assert.equal(blockingIssues(config).length, 0)
  assert.equal(config.issues[0].key, 'NEXT_PUBLIC_PRIVY_APP_ID')
})

test('鏈：已知鏈的名稱；未知 chainId 不捏造名稱', () => {
  assert.equal(chainDisplayName(84532), 'Base Sepolia')
  assert.equal(chainDisplayName(31337), 'Anvil')
  assert.equal(chainDisplayName(999999), 'chainId 999999')
  assert.equal(chainDisplayName(null), '未知網路')
  assert.equal(getKnownChain(84532)?.id, 84532)
  assert.equal(getKnownChain(31337)?.id, 31337)
  assert.equal(getKnownChain(1), null)
})

test('鏈：CAIP-2 解析', () => {
  assert.equal(parseCaip2('eip155:84532'), 84532)
  assert.equal(parseCaip2('eip155:31337'), 31337)
  assert.equal(parseCaip2('eip155:0'), null)
  assert.equal(parseCaip2('solana:mainnet'), null)
  assert.equal(parseCaip2('84532'), null)
  assert.equal(parseCaip2(undefined), null)
  assert.equal(toCaip2(84532), 'eip155:84532')
})

const goodConfig = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, chainId: '31337', privyAppId: 'x' }, prod)

test('環境：設定錯誤優先於一切，不看 meta', () => {
  const config = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, chainId: 'abc', privyAppId: 'x' }, prod)
  const state = deriveEnvironment(config, { data: meta(), error: null })
  assert.equal(state.status, 'config-error')
})

test('環境：尚未取得 meta → loading；取得失敗 → unavailable', () => {
  assert.deepEqual(deriveEnvironment(goodConfig, { data: undefined, error: null }), { status: 'loading' })
  const error = new ApiError({ kind: 'network' })
  assert.deepEqual(deriveEnvironment(goodConfig, { data: undefined, error }), { status: 'unavailable', error })
})

test('環境：chainId 與 Gateway 不一致 → chain-mismatch（不寫死 84532）', () => {
  const expecting84532 = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, privyAppId: 'x' }, prod)
  assert.deepEqual(deriveEnvironment(expecting84532, { data: meta(), error: null }), {
    status: 'chain-mismatch',
    expectedChainId: 84532,
    gatewayChainId: 31337,
    pinned: null,
  })
  // 把預期鏈設為 31337（本機 anvil）就一致
  assert.equal(deriveEnvironment(goodConfig, { data: meta(), error: null }).status, 'ready')
})

test('環境：meta 自相矛盾或 USDC 小數位不是 6 → invalid-meta', () => {
  assert.equal(
    deriveEnvironment(goodConfig, { data: meta({ caip2: 'eip155:84532' }), error: null }).status,
    'invalid-meta'
  )
  assert.equal(deriveEnvironment(goodConfig, { data: meta({ usdcDecimals: 18 }), error: null }).status, 'invalid-meta')
})

test('環境：ready 時部署範圍取自 meta；更新失敗時標示 meta 已過期', () => {
  const ready = deriveEnvironment(goodConfig, { data: meta(), error: null })
  assert.equal(ready.status, 'ready')
  assert.deepEqual(ready.scope, { chainId: 31337, vault: VAULT })
  assert.equal(ready.metaStale, false)

  const error = new ApiError({ kind: 'network' })
  const stale = deriveEnvironment(goodConfig, { data: meta(), error })
  assert.equal(stale.status, 'ready')
  assert.equal(stale.metaStale, true)
  assert.equal(stale.metaError, error)
})
