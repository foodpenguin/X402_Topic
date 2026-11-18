// 釘選部署位址（NEXT_PUBLIC_DEPLOYMENT；FIX_PLAN FP-2、F-2、N-11）：設定解析、環境狀態與各功能能否使用。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError } from '../api/errors.ts'
import { parseMeta } from '../api/validate.ts'
import { DEFAULT_API_BASE_URL, blockingIssues, parseAppConfig, parseDeploymentPin, pinnedSource } from '../config.ts'
import { chainDeployment, deriveEnvironment, featureAccess, routerPinProblems } from '../environment.ts'

// foundry/deployments/84532*.json 與 11155111.source-router.json
const PIN = {
  chainId: 84532,
  vault: '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5',
  exitManager: '0x36317f633D2c500c1cD0F2be7C3Cc3dD6c2916A3',
  registry: '0x1dbd73643d4F0874F8Bca92c89e133583b0CB5F6',
  dispute: '0x5cE7d5D4d939096D96A6f7Cbc2AbE25d7fD3706D',
  depositRouter: '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df',
  quoter: '0xC5290058841028F1614F3A6F0F5816cAd0df5E27',
  solver: '0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23',
  sourceChainId: 11155111,
  sourceDomain: 0,
  sourceTokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
  sourceRouter: '0x1f256ae0941f9Ba3DBC22823034D745B7318Dec1',
  irisUrl: 'https://iris-api-sandbox.circle.com/',
}
const OTHER = '0x9999999999999999999999999999999999999999'
const prod = { isProduction: true }

const configWith = (pin) =>
  parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, chainId: '84532', privyAppId: 'x', deployment: pin === undefined ? undefined : JSON.stringify(pin) }, prod)

const meta = (contracts = {}) =>
  parseMeta({
    chainId: 84532,
    caip2: 'eip155:84532',
    deployment: {
      deployBlock: 1,
      contracts: { vault: PIN.vault, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', registry: PIN.registry, dispute: PIN.dispute, exitManager: PIN.exitManager, ...contracts },
    },
    usdcDecimals: 6,
    params: {},
    indexer: { status: 'synced' },
    serverTime: 1790000000,
  })

test('NEXT_PUBLIC_DEPLOYMENT：合法的釘選值（含跨鏈欄位）', () => {
  const { deployment, issues } = parseDeploymentPin(JSON.stringify(PIN), 84532)
  assert.deepEqual(issues, [])
  assert.equal(deployment.vault, PIN.vault)
  assert.equal(deployment.depositRouter, PIN.depositRouter)
  assert.equal(deployment.quoter, PIN.quoter)
  assert.equal(deployment.weth, null)
  assert.equal(parseDeploymentPin(JSON.stringify({ ...PIN, weth: '0x4200000000000000000000000000000000000006' }), 84532).deployment.weth, '0x4200000000000000000000000000000000000006')
  assert.equal(parseDeploymentPin(JSON.stringify({ ...PIN, weth: '0x42' }), 84532).deployment, null)
  // 舊格式（單一來源鏈的欄位）解析成只有一條的 sources 清單
  assert.deepEqual(deployment.crosschain, {
    solver: PIN.solver,
    sources: [{ chainId: 11155111, domain: 0, tokenMessenger: PIN.sourceTokenMessenger, router: PIN.sourceRouter, quoter: null }],
    irisUrl: 'https://iris-api-sandbox.circle.com',
  })
  // 沒有 Router 與跨鏈欄位的部署
  const minimal = parseDeploymentPin(JSON.stringify({ chainId: 84532, vault: PIN.vault, exitManager: PIN.exitManager, registry: PIN.registry, dispute: PIN.dispute }), 84532)
  assert.equal(minimal.deployment.depositRouter, null)
  assert.equal(minimal.deployment.quoter, null)
  assert.equal(minimal.deployment.crosschain, null)
  // 未設定：沒有釘選、沒有 issue
  assert.deepEqual(parseDeploymentPin(undefined, 84532), { deployment: null, issues: [] })
  assert.deepEqual(parseDeploymentPin('  ', 84532), { deployment: null, issues: [] })
})

test('NEXT_PUBLIC_DEPLOYMENT：寫錯時是阻擋性錯誤，不會默默退回信任 /meta', () => {
  const bad = [
    'not json',
    '[1,2]',
    JSON.stringify({ ...PIN, chainId: 31337 }),
    JSON.stringify({ ...PIN, vault: undefined }),
    JSON.stringify({ ...PIN, exitManager: '0x0000000000000000000000000000000000000000' }),
    JSON.stringify({ ...PIN, dispute: '0x1234' }),
    JSON.stringify({ ...PIN, depositRouter: 42 }),
    JSON.stringify({ ...PIN, sourceChainId: undefined }),
    JSON.stringify({ ...PIN, irisUrl: 'http://iris.example.com' }),
    JSON.stringify({ chainId: 84532, vault: PIN.vault, exitManager: PIN.exitManager, registry: PIN.registry, dispute: PIN.dispute, solver: PIN.solver }),
  ]
  for (const text of bad) {
    const config = parseAppConfig({ apiBaseUrl: DEFAULT_API_BASE_URL, chainId: '84532', privyAppId: 'x', deployment: text }, prod)
    assert.equal(config.deployment, null, text)
    assert.equal(blockingIssues(config)[0]?.key, 'NEXT_PUBLIC_DEPLOYMENT', text)
    assert.equal(deriveEnvironment(config, { data: meta(), error: null }).status, 'config-error', text)
  }
  // 拼錯的欄位名稱：警告（必要欄位缺漏另外會是錯誤）
  const typo = parseDeploymentPin(JSON.stringify({ ...PIN, quotter: PIN.quoter }), 84532)
  assert.equal(typo.issues[0].level, 'warning')
  assert.match(typo.issues[0].message, /quotter/)
})

// ── 多條來源鏈的釘選（sources[]）──────────────────────────────────────────

const BASE_PIN = { chainId: 84532, vault: PIN.vault, exitManager: PIN.exitManager, registry: PIN.registry, dispute: PIN.dispute, solver: PIN.solver, irisUrl: PIN.irisUrl }
const SEPOLIA_SOURCE = { chainId: 11155111, domain: 0, tokenMessenger: PIN.sourceTokenMessenger, router: PIN.sourceRouter, quoter: '0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3' }
const ARB_SOURCE = { chainId: 421614, domain: 3, tokenMessenger: PIN.sourceTokenMessenger }

test('NEXT_PUBLIC_DEPLOYMENT：新格式 sources[] 可列多條來源鏈，順序即釘選順序', () => {
  const { deployment, issues } = parseDeploymentPin(JSON.stringify({ ...BASE_PIN, sources: [SEPOLIA_SOURCE, ARB_SOURCE] }), 84532)
  assert.deepEqual(issues, [])
  assert.deepEqual(deployment.crosschain.sources, [SEPOLIA_SOURCE, { ...ARB_SOURCE, router: null, quoter: null }])
  assert.equal(pinnedSource(deployment, 421614).domain, 3)
  assert.equal(pinnedSource(deployment, 1), null)
  assert.equal(pinnedSource(null, 421614), null)
  // 新舊格式解析出相同的結構
  const legacy = parseDeploymentPin(JSON.stringify(PIN), 84532).deployment.crosschain.sources
  const modern = parseDeploymentPin(JSON.stringify({ ...BASE_PIN, sources: [{ chainId: 11155111, domain: 0, tokenMessenger: PIN.sourceTokenMessenger, router: PIN.sourceRouter }] }), 84532)
  assert.deepEqual(modern.deployment.crosschain.sources, legacy)
  // sources[] 裡拼錯的欄位：警告
  const typo = parseDeploymentPin(JSON.stringify({ ...BASE_PIN, sources: [{ ...ARB_SOURCE, routr: PIN.sourceRouter }] }), 84532)
  assert.equal(typo.issues[0].level, 'warning')
  assert.match(typo.issues[0].message, /sources\[0\]\.routr/)
})

test('NEXT_PUBLIC_DEPLOYMENT：新舊格式並存、sources 寫錯都是阻擋性錯誤', () => {
  const bad = [
    // 新舊並存：不猜哪一份才對
    { ...BASE_PIN, sources: [SEPOLIA_SOURCE], sourceChainId: 11155111 },
    { ...BASE_PIN, sources: [SEPOLIA_SOURCE], sourceRouter: PIN.sourceRouter },
    { ...BASE_PIN, sources: [] },
    { ...BASE_PIN, sources: {} },
    { ...BASE_PIN, sources: ['x'] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, chainId: 0 }] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, domain: -1 }] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, tokenMessenger: undefined }] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, router: '0x1234' }] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, quoter: '0x0000000000000000000000000000000000000000' }] },
    // 重複的鏈或 domain、來源鏈等於目標鏈
    { ...BASE_PIN, sources: [ARB_SOURCE, ARB_SOURCE] },
    { ...BASE_PIN, sources: [SEPOLIA_SOURCE, { ...ARB_SOURCE, domain: 0 }] },
    { ...BASE_PIN, sources: [{ ...ARB_SOURCE, chainId: 84532 }] },
    // 有 sources 卻沒有 Solver
    { ...BASE_PIN, solver: undefined, sources: [ARB_SOURCE] },
  ]
  for (const pin of bad) {
    const config = configWith(pin)
    assert.equal(config.deployment, null, JSON.stringify(pin))
    assert.equal(blockingIssues(config)[0]?.key, 'NEXT_PUBLIC_DEPLOYMENT', JSON.stringify(pin))
  }
  assert.match(parseDeploymentPin(JSON.stringify(bad[0]), 84532).issues[0].message, /sourceChainId/)
})

test('環境：有釘選且 /meta 一致 → ready（標示已釘選）', () => {
  const state = deriveEnvironment(configWith(PIN), { data: meta({ vault: PIN.vault.toLowerCase() }), error: null })
  assert.equal(state.status, 'ready')
  assert.equal(state.pinned.vault, PIN.vault)
  const access = featureAccess(state, 'gateway')
  assert.equal(access.ok, true)
  assert.equal(access.deployment.pinned, true)
  assert.equal(access.deployment.offline, false)
})

test('環境：有釘選、/meta 不符 → deployment-mismatch：需要 Gateway 的操作被擋，鏈上退路仍以釘選位址運作', () => {
  for (const contracts of [{ vault: OTHER }, { exitManager: OTHER }, { registry: OTHER }, { dispute: OTHER }, { exitManager: null }]) {
    const state = deriveEnvironment(configWith(PIN), { data: meta(contracts), error: null })
    assert.equal(state.status, 'deployment-mismatch', JSON.stringify(contracts))
    assert.ok(state.problems.length > 0)
    const gateway = featureAccess(state, 'gateway')
    assert.equal(gateway.ok, false)
    assert.equal(gateway.reason, 'deployment-mismatch')
    // 被入侵的 Gateway 只要回報錯誤的位址，不能讓網站的 Exit 失效
    for (const feature of ['exit', 'withdraw-resume', 'dispute']) {
      const access = featureAccess(state, feature)
      assert.equal(access.ok, true, feature)
      assert.equal(access.deployment.offline, true)
      assert.equal(access.deployment.fallback, 'untrusted')
      // 一律用釘選的位址，不是 Gateway 回報的
      assert.equal(access.deployment.contracts.vault, PIN.vault)
      assert.equal(access.deployment.contracts.exitManager, PIN.exitManager)
    }
  }
})

test('環境：有釘選時，鏈不一致或 meta 內容無效也不擋鏈上退路；沒有釘選時照舊全部停止', () => {
  const wrongChain = parseMeta({
    chainId: 31337,
    caip2: 'eip155:31337',
    deployment: { deployBlock: 1, contracts: { vault: OTHER } },
    usdcDecimals: 6,
    params: {},
    indexer: { status: 'synced' },
  })
  const badDecimals = parseMeta({
    chainId: 84532,
    caip2: 'eip155:84532',
    deployment: { deployBlock: 1, contracts: { vault: PIN.vault } },
    usdcDecimals: 18,
    params: {},
    indexer: { status: 'synced' },
  })
  for (const [data, status] of [
    [wrongChain, 'chain-mismatch'],
    [badDecimals, 'invalid-meta'],
  ]) {
    const pinned = deriveEnvironment(configWith(PIN), { data, error: null })
    assert.equal(pinned.status, status)
    assert.equal(featureAccess(pinned, 'gateway').ok, false)
    assert.equal(featureAccess(pinned, 'gateway').reason, 'deployment-mismatch')
    const exit = featureAccess(pinned, 'exit')
    assert.equal(exit.ok, true, status)
    assert.equal(exit.deployment.chainId, 84532)
    assert.equal(exit.deployment.contracts.exitManager, PIN.exitManager)

    const unpinned = deriveEnvironment(configWith(undefined), { data, error: null })
    assert.equal(unpinned.status, status)
    assert.equal(featureAccess(unpinned, 'exit').ok, false)
    assert.equal(featureAccess(unpinned, 'exit').reason, 'not-ready')
    assert.equal(chainDeployment(unpinned), null)
  }
})

test('環境：有釘選、/meta 拿不到 → offline：Exit、續送出金憑證、爭議可用（用釘選位址），其餘為停機', () => {
  const error = new ApiError({ kind: 'network' })
  const state = deriveEnvironment(configWith(PIN), { data: undefined, error })
  assert.equal(state.status, 'offline')
  assert.deepEqual(state.scope, { chainId: 84532, vault: PIN.vault })
  for (const feature of ['exit', 'withdraw-resume', 'dispute']) {
    const access = featureAccess(state, feature)
    assert.equal(access.ok, true, feature)
    assert.equal(access.deployment.offline, true)
    assert.equal(access.deployment.fallback, 'unreachable')
    assert.equal(access.deployment.contracts.exitManager, PIN.exitManager)
    assert.equal(access.deployment.contracts.dispute, PIN.dispute)
    // USDC 不釘選：一律在鏈上向 Vault 讀取
    assert.equal(access.deployment.contracts.usdc, null)
  }
  const gateway = featureAccess(state, 'gateway')
  assert.equal(gateway.ok, false)
  assert.equal(gateway.reason, 'gateway-down')
  // 還在載入中（尚未失敗）不是 offline
  assert.equal(deriveEnvironment(configWith(PIN), { data: undefined, error: null }).status, 'loading')
})

test('環境：未設定釘選 → 現行行為（取不到 meta 即 unavailable，任何寫入都不行）', () => {
  const config = configWith(undefined)
  assert.equal(config.deployment, null)
  const error = new ApiError({ kind: 'network' })
  const down = deriveEnvironment(config, { data: undefined, error })
  assert.deepEqual(down, { status: 'unavailable', error })
  assert.equal(featureAccess(down, 'exit').ok, false)
  assert.equal(featureAccess(down, 'exit').reason, 'not-ready')
  const ready = deriveEnvironment(config, { data: meta({ vault: OTHER }), error: null })
  assert.equal(ready.status, 'ready')
  assert.equal(ready.pinned, null)
  assert.equal(featureAccess(ready, 'exit').deployment.contracts.vault, OTHER)
  assert.equal(featureAccess(ready, 'exit').deployment.pinned, false)
})

test('Gasless／Zap 的 Router 與 Quoter 必須等於釘選值（N-11）', () => {
  const { deployment } = parseDeploymentPin(JSON.stringify(PIN), 84532)
  assert.deepEqual(routerPinProblems(null, { router: OTHER }), [])
  assert.deepEqual(routerPinProblems(deployment, { router: PIN.depositRouter.toLowerCase(), quoter: PIN.quoter }), [])
  assert.equal(routerPinProblems(deployment, { router: OTHER }).length, 1)
  assert.equal(routerPinProblems(deployment, { router: PIN.depositRouter, quoter: OTHER }).length, 1)
  const noRouter = parseDeploymentPin(JSON.stringify({ ...PIN, depositRouter: null }), 84532).deployment
  assert.equal(routerPinProblems(noRouter, { router: PIN.depositRouter }).length, 1)
})
