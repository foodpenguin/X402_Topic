import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  parseMacaroonCount,
  parseMeta,
  parseProviderBalance,
  parseProviderList,
  parseProviderProfile,
  parseUserBalance,
} from '../api/validate.ts'

const ADDR = '0x1234567890abcdef1234567890abcdef12345678'
const VAULT = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'

// 以下樣本取自 Backend/docs/API_v3_Frontend_Contract.md
const metaBody = () => ({
  protocolVersion: 'v3',
  chainId: 31337,
  caip2: 'eip155:31337',
  deployment: {
    deployBlock: 0,
    contracts: { vault: VAULT, usdc: ADDR, registry: ADDR, dispute: ADDR, exitManager: ADDR },
  },
  usdcDecimals: 6,
  params: { maxMacaroonTtl: 3600, settlementGrace: 7200, settlementFeeBps: 0 },
  indexer: {
    status: 'synced',
    reason: null,
    finality: 'safe',
    headBlock: 120,
    safeBlock: 118,
    scannedBlock: 118,
    appliedBlock: 118,
    lagBlocks: 0,
    gaps: { count: 0, lowestBlock: null },
    updatedAt: '2026-10-03T12:00:00.000Z',
  },
  serverTime: 1790000000,
})

const userBalanceBody = () => ({
  address: ADDR,
  availableBalance: '1000000',
  lockedBalance: '0',
  spentUnposted: '0',
  withdrawPending: '0',
  bondHeld: '0',
  disputeReserved: '0',
  totalBalance: '1000000',
  onChainBalance: '1000000',
  activeMacaroons: 0,
  deficit: false,
  asOf: { appliedBlock: 118, updatedAt: '2026-10-03T12:00:00.000Z' },
})

const providerBody = () => ({
  address: ADDR,
  endpointUrl: 'https://api.example.com',
  pubKey: null,
  openapiURI: null,
  stakeAmount: '100000000',
  isActive: true,
  tags: [],
  supportedChains: [31337],
  cooldownEnd: null,
})

const providerBalanceBody = () => ({
  address: ADDR,
  totalEarned: '400000',
  pendingBalance: '400000',
  availableBalance: '0',
  disputeReserved: '0',
  withdrawableBalance: '0',
  onChainBalance: '0',
  awaitingSettlement: '400000',
  nextBatchEta: 1790003600,
  activeMacaroons: 0,
  isFrozen: false,
  asOf: { appliedBlock: 118, updatedAt: '2026-10-03T12:00:00.000Z' },
})

function invalid(fn) {
  assert.throws(fn, (error) => error.name === 'ApiError' && error.kind === 'invalid_response')
}

test('parseMeta：契約樣本', () => {
  const meta = parseMeta(metaBody())
  assert.equal(meta.chainId, 31337)
  assert.equal(meta.deployment.contracts.vault, VAULT)
  assert.equal(meta.deployment.deployBlock, 0)
  assert.equal(meta.indexer.status, 'synced')
  assert.equal(meta.indexer.appliedBlock, 118)
  assert.deepEqual(meta.indexer.gaps, { count: 0, lowestBlock: null })
})

test('parseMeta：RPC 不可用時 headBlock／safeBlock／lagBlocks 為 null（未知），不是 0', () => {
  const body = metaBody()
  Object.assign(body.indexer, {
    status: 'degraded',
    reason: 'rpc unavailable',
    headBlock: null,
    safeBlock: null,
    lagBlocks: null,
  })
  const meta = parseMeta(body)
  assert.equal(meta.indexer.status, 'degraded')
  assert.equal(meta.indexer.headBlock, null)
  assert.equal(meta.indexer.safeBlock, null)
  assert.equal(meta.indexer.lagBlocks, null)
  assert.equal(meta.indexer.appliedBlock, 118)
})

test('parseMeta：未知的 indexer.status 降為 unknown，絕不當成 synced', () => {
  const body = metaBody()
  body.indexer.status = 'catching_up'
  const meta = parseMeta(body)
  assert.equal(meta.indexer.status, 'unknown')
  assert.equal(meta.indexer.rawStatus, 'catching_up')
  delete body.indexer.status
  assert.equal(parseMeta(body).indexer.status, 'unknown')
})

test('parseMeta：缺少核心欄位或型別錯誤 → invalid_response', () => {
  invalid(() => parseMeta(null))
  invalid(() => parseMeta([]))
  invalid(() => parseMeta({ ...metaBody(), chainId: '31337' }))
  invalid(() => parseMeta({ ...metaBody(), chainId: 0 }))
  invalid(() => parseMeta({ ...metaBody(), usdcDecimals: '6' }))
  invalid(() => parseMeta({ ...metaBody(), indexer: undefined }))
  const badVault = metaBody()
  badVault.deployment.contracts.vault = '0x123'
  invalid(() => parseMeta(badVault))
  const noDeployment = metaBody()
  delete noDeployment.deployment
  invalid(() => parseMeta(noDeployment))
})

test('parseUserBalance：契約樣本與 onChainBalance=null', () => {
  const balance = parseUserBalance(userBalanceBody())
  assert.equal(balance.availableBalance, '1000000')
  assert.equal(balance.activeMacaroons, 0)
  const unknown = parseUserBalance({ ...userBalanceBody(), onChainBalance: null })
  assert.equal(unknown.onChainBalance, null)
  // 欄位缺漏同樣是未知，不補 0
  const body = userBalanceBody()
  delete body.onChainBalance
  assert.equal(parseUserBalance(body).onChainBalance, null)
})

test('parseUserBalance：金額不是十進位字串一律拒絕（含 number 與浮點字串）', () => {
  invalid(() => parseUserBalance({ ...userBalanceBody(), availableBalance: 1000000 }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), availableBalance: '1.5' }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), availableBalance: null }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), lockedBalance: undefined }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), onChainBalance: 0 }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), activeMacaroons: '0' }))
  invalid(() => parseUserBalance({ ...userBalanceBody(), address: 'nope' }))
})

test('parseMacaroonCount：取 pagination.totalItems', () => {
  const page = (totalItems) => ({ page: 1, pageSize: 1, totalItems, totalPages: 1 })
  assert.equal(parseMacaroonCount({ data: [{}], pagination: page(7) }), 7)
  assert.equal(parseMacaroonCount({ data: [], pagination: page(0) }), 0)
  invalid(() => parseMacaroonCount({ data: [] }))
  invalid(() => parseMacaroonCount({ pagination: page(1) }))
  invalid(() => parseMacaroonCount({ data: [], pagination: page('7') }))
})

test('parseProviderList：契約樣本；endpointUrl 不要求是合法 URL', () => {
  const list = parseProviderList({
    data: [
      providerBody(),
      { ...providerBody(), endpointUrl: 'not a url', tags: ['LLM', '', 3], supportedChains: [84532, 'x'] },
    ],
    pagination: { page: 1, pageSize: 24, totalItems: 30, totalPages: 2 },
  })
  assert.equal(list.data.length, 2)
  assert.equal(list.data[1].endpointUrl, 'not a url')
  assert.deepEqual(list.data[1].tags, ['LLM'])
  assert.deepEqual(list.data[1].supportedChains, [84532])
  assert.equal(list.pagination.totalItems, 30)

  // endpointUrl 缺漏或型別錯誤不會讓整頁失敗
  const odd = parseProviderList({
    data: [{ ...providerBody(), endpointUrl: null, tags: null, supportedChains: undefined }],
    pagination: { page: 1, pageSize: 24, totalItems: 1, totalPages: 1 },
  })
  assert.equal(odd.data[0].endpointUrl, '')
  assert.deepEqual(odd.data[0].tags, [])
  assert.deepEqual(odd.data[0].supportedChains, [])
})

test('parseProviderList：stakeAmount 或 address 不合法 → invalid_response', () => {
  const pagination = { page: 1, pageSize: 24, totalItems: 1, totalPages: 1 }
  invalid(() => parseProviderList({ data: [{ ...providerBody(), stakeAmount: 100 }], pagination }))
  invalid(() => parseProviderList({ data: [{ ...providerBody(), address: '0x1' }], pagination }))
  invalid(() => parseProviderList({ data: 'x', pagination }))
})

test('parseProviderProfile：冷卻中', () => {
  const profile = parseProviderProfile({
    ...providerBody(),
    isActive: false,
    cooldownEnd: 1790604800,
    registeredAt: 1790000000,
    totalEarned: '0',
    activeDisputeCount: 0,
    openapiSpec: null,
  })
  assert.equal(profile.isActive, false)
  assert.equal(profile.cooldownEnd, 1790604800)
  assert.equal(profile.registeredAt, 1790000000)
})

test('parseProviderBalance：withdrawableBalance 區分「後端未提供」與「未知」', () => {
  const full = parseProviderBalance(providerBalanceBody())
  assert.equal(full.withdrawableBalance, '0')
  assert.equal(full.totalEarned, '400000')
  assert.equal(full.pendingBalance, '400000')

  const legacy = providerBalanceBody()
  delete legacy.withdrawableBalance
  assert.equal(parseProviderBalance(legacy).withdrawableBalance, undefined)

  assert.equal(parseProviderBalance({ ...providerBalanceBody(), withdrawableBalance: null }).withdrawableBalance, null)
  assert.equal(parseProviderBalance({ ...providerBalanceBody(), onChainBalance: null }).onChainBalance, null)
  invalid(() => parseProviderBalance({ ...providerBalanceBody(), totalEarned: 0.4 }))
})
