// 跨鏈入金的多條來源鏈（Ethereum Sepolia 與 Arbitrum Sepolia）：Gateway 回應解析（新欄位與舊欄位退回）、
// 來源鏈選擇、釘選核對每條來源鏈、自行入帳依來源鏈取 domain。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fetchCrossChainQuote, parseCrossChainConfig } from '../api/crosschain.ts'
import { parseDeploymentPin } from '../config.ts'
import {
  crossChainSourceOptions,
  pinnedCrossChainProblems,
  pinnedSourceProblems,
  selectSourceOption,
  selfSettleConfig,
  sourceFeeSource,
  sourceStatusProblem,
} from '../crosschain/index.ts'

const TOKEN = '0x1234567890abcdef1234567890abcdef12345678'
const SEP = { chainId: 11155111, name: 'Ethereum Sepolia', domain: 0, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA', confirmations: 2 }
const ARB = { chainId: 421614, name: 'Arbitrum Sepolia', domain: 3, usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA', confirmations: 3 }
const SEP_ROUTER = '0x1f256ae0941f9Ba3DBC22823034D745B7318Dec1'
const ARB_ROUTER = '0x3333333333333333333333333333333333333333'

const multiConfig = (sources, extra = {}) =>
  parseCrossChainConfig({
    enabled: true,
    destination: { chainId: 84532, domain: 6, solver: '0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23', vault: '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5', usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
    sources,
    fees: { cctpFastFeeBps: 1, cctpStandardFeeBps: 0, cctpFeeSource: 'circle' },
    attestationApi: 'https://iris-api-sandbox.circle.com',
    ...extra,
  })

const multiPin = (sources) =>
  parseDeploymentPin(
    JSON.stringify({
      chainId: 84532,
      vault: '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5',
      exitManager: '0x36317f633D2c500c1cD0F2be7C3Cc3dD6c2916A3',
      registry: '0x1dbd73643d4F0874F8Bca92c89e133583b0CB5F6',
      dispute: '0x5cE7d5D4d939096D96A6f7Cbc2AbE25d7fD3706D',
      solver: '0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23',
      sources,
      irisUrl: 'https://iris-api-sandbox.circle.com',
    }),
    84532
  ).deployment

const PIN_BOTH = multiPin([
  { chainId: 11155111, domain: 0, tokenMessenger: SEP.tokenMessenger, router: SEP_ROUTER },
  { chainId: 421614, domain: 3, tokenMessenger: ARB.tokenMessenger, router: ARB_ROUTER },
])

test('env 範例的 NEXT_PUBLIC_DEPLOYMENT（新格式 sources）解析後沒有任何問題', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const file of ['config/env.example', '.env.example']) {
    const line = readFileSync(path.join(root, file), 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('# NEXT_PUBLIC_DEPLOYMENT='))
    assert.ok(line, file)
    const { deployment, issues } = parseDeploymentPin(line.slice('# NEXT_PUBLIC_DEPLOYMENT='.length), 84532)
    assert.deepEqual(issues, [], file)
    assert.deepEqual(deployment.crosschain.sources.map((s) => [s.chainId, s.domain]), [[11155111, 0]], file)
  }
})

test('parseCrossChainConfig：每條來源鏈的狀態、SourceRouter 與 Circle 費率；舊版沒有這些欄位時為 null', () => {
  const cfg = multiConfig([
    { ...SEP, available: true, status: 'ok', reason: null, sourceRouter: SEP_ROUTER, cctpFees: { fastFeeBps: 1, standardFeeBps: 0, source: 'circle' } },
    { ...ARB, available: false, status: 'unverified', reason: 'RPC chainId mismatch', sourceRouter: null, cctpFees: { fastFeeBps: 1.3, standardFeeBps: 0, source: 'fallback' } },
    { ...ARB, chainId: 10, status: 'weird' },
  ])
  assert.deepEqual(
    cfg.sources.map((s) => [s.chainId, s.available, s.status, s.reason, s.sourceRouter]),
    [
      [11155111, true, 'ok', null, SEP_ROUTER],
      [421614, false, 'unverified', 'RPC chainId mismatch', null],
      // 不認得的狀態不可被當成可用
      [10, null, 'unverified', null, null],
    ]
  )
  assert.deepEqual(cfg.sources[1].cctpFees, { fastFeeBps: 1.3, standardFeeBps: 0, source: 'fallback' })
  const legacy = multiConfig([SEP])
  const s = legacy.sources[0]
  assert.deepEqual([s.available, s.status, s.reason, s.sourceRouter, s.cctpFees], [null, null, null, null, null])
  assert.throws(() => multiConfig([{ ...SEP, sourceRouter: '0x12' }]), /sourceRouter/)
  assert.throws(() => multiConfig([{ ...SEP, status: 3 }]), /status/)
  // 費率：有每條來源鏈的費率時用它；舊版的頂層費率只屬於第一條來源鏈
  assert.equal(sourceFeeSource(cfg, cfg.sources[1]), 'fallback')
  const legacyTwo = multiConfig([SEP, ARB])
  assert.equal(sourceFeeSource(legacyTwo, legacyTwo.sources[0]), 'circle')
  assert.equal(sourceFeeSource(legacyTwo, legacyTwo.sources[1]), null)
})

test('fetchCrossChainQuote：帶上所選的來源鏈；回應屬於另一條來源鏈時視為無效', async () => {
  const calls = []
  const body = (sourceChainId) => ({
    sourceChainId,
    amount: '1000000',
    mode: 'solver',
    minFinalityThreshold: 2000,
    maxFee: '0',
    fronted: { available: false, reason: null, userAmount: null, platformFee: '0' },
    direct: { userAmount: '999000', platformFee: '1000', cctpMaxFee: '0' },
  })
  const fetchWith = (reply) => async (url) => {
    calls.push(String(url))
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const opts = { baseUrl: 'http://x/v1' }
  const quote = await fetchCrossChainQuote('1000000', 'solver', { ...opts, fetchImpl: fetchWith(body(421614)), sourceChainId: 421614 })
  assert.equal(quote.sourceChainId, 421614)
  assert.match(calls[0], /sourceChainId=421614/)
  await assert.rejects(fetchCrossChainQuote('1000000', 'solver', { ...opts, fetchImpl: fetchWith(body(11155111)), sourceChainId: 421614 }), /sourceChainId/)
  // 舊版 Gateway 不回傳 sourceChainId；沒有指定來源鏈時不帶參數
  const legacy = await fetchCrossChainQuote('1000000', 'solver', { ...opts, fetchImpl: fetchWith(body(undefined)) })
  assert.equal(legacy.sourceChainId, null)
  assert.doesNotMatch(calls[2], /sourceChainId/)
})

test('來源鏈清單：Gateway 不可用、Circle 位址或釘選不符的只停用那一條；釘選中沒有的不提供', () => {
  const cfg = multiConfig([
    { ...SEP, status: 'ok', available: true, sourceRouter: SEP_ROUTER },
    { ...ARB, status: 'ok', available: true, sourceRouter: ARB_ROUTER },
  ])
  // 沒有釘選：兩條都可用，預設第一條
  const open = crossChainSourceOptions(cfg, null)
  assert.deepEqual(open.options.map((o) => [o.chainId, o.usable]), [[11155111, true], [421614, true]])
  assert.equal(selectSourceOption(open.options, null).chainId, 11155111)
  assert.equal(selectSourceOption(open.options, 421614).chainId, 421614)
  assert.equal(selectSourceOption(open.options, 999).chainId, 11155111, '選過的鏈不在清單裡：回到預設')

  // 有釘選且一致
  assert.deepEqual(crossChainSourceOptions(cfg, PIN_BOTH).options.map((o) => o.usable), [true, true])

  // 釘選只有 Sepolia：Gateway 回報的 Arbitrum 不提供
  const onlySep = multiPin([{ chainId: 11155111, domain: 0, tokenMessenger: SEP.tokenMessenger, router: SEP_ROUTER }])
  const filtered = crossChainSourceOptions(cfg, onlySep)
  assert.deepEqual(filtered.options.map((o) => o.chainId), [11155111])
  assert.deepEqual(filtered.ignored, [421614])
  assert.equal(pinnedSourceProblems(cfg.sources[1], onlySep), null)
  assert.deepEqual(pinnedSourceProblems(cfg.sources[1], null), [], '沒有釘選時由畫面揭露信任 Gateway')

  // 釘選的 domain、TokenMessenger 或 SourceRouter 與 Gateway 不同：只停用那一條
  const wrongArb = multiPin([
    { chainId: 11155111, domain: 0, tokenMessenger: SEP.tokenMessenger, router: SEP_ROUTER },
    { chainId: 421614, domain: 3, tokenMessenger: ARB.tokenMessenger, router: SEP_ROUTER },
  ])
  const mismatch = crossChainSourceOptions(cfg, wrongArb).options
  assert.deepEqual(mismatch.map((o) => o.usable), [true, false])
  assert.match(mismatch[1].problems[0], /SourceRouter/)
  assert.equal(pinnedSourceProblems({ ...cfg.sources[1], domain: 7 }, PIN_BOTH).length, 1)
  assert.equal(pinnedSourceProblems({ ...cfg.sources[1], tokenMessenger: TOKEN }, PIN_BOTH).length, 1)

  // Gateway 回報不可用（RPC 尚未通過核對或已停用）：列出但不可用，附原因；預設改為第一條可用的
  const down = multiConfig([
    { ...SEP, status: 'disabled', available: false, reason: 'disabled at startup' },
    { ...ARB, status: 'ok', available: true },
  ])
  const downOptions = crossChainSourceOptions(down, null).options
  assert.deepEqual(downOptions.map((o) => o.usable), [false, true])
  assert.match(downOptions[0].problems[0], /停用.*disabled at startup/)
  assert.equal(selectSourceOption(downOptions, null).chainId, 421614)
  assert.equal(selectSourceOption(downOptions, 11155111).chainId, 11155111, '使用者選了不可用的鏈：保留，讓畫面顯示原因')
  assert.equal(crossChainSourceOptions(multiConfig([{ ...SEP, available: false }]), null).options[0].usable, false)
  assert.equal(sourceStatusProblem(cfg.sources[0]), null)
  assert.equal(sourceStatusProblem({ ...cfg.sources[0], status: null, available: null }), null, '舊版 Gateway 沒有狀態：視為可用')

  // Circle 位址被換掉：只停用那一條
  const evil = multiConfig([SEP, { ...ARB, usdc: TOKEN }])
  assert.deepEqual(crossChainSourceOptions(evil, null).options.map((o) => o.usable), [true, false])

  // 前端沒有這條鏈的參數（無法切換錢包）
  const unknown = crossChainSourceOptions(multiConfig([{ ...SEP, chainId: 31999, name: 'X' }]), null).options[0]
  assert.equal(unknown.usable, false)

  // 都不可用時仍回傳第一條（顯示原因）；清單是空的回傳 null
  assert.equal(selectSourceOption([{ chainId: 1, usable: false }, { chainId: 2, usable: false }], null).chainId, 1)
  assert.equal(selectSourceOption([], null), null)

  // Gateway 停機：列出釘選的來源鏈，只供自行入帳（不能送出新的燒毀）
  const offline = crossChainSourceOptions(null, PIN_BOTH)
  assert.deepEqual(offline.options.map((o) => [o.chainId, o.usable, o.source]), [[11155111, false, null], [421614, false, null]])
  assert.deepEqual(crossChainSourceOptions(null, null).options, [])
})

test('多條來源鏈：pinnedCrossChainProblems 只核對共用的部分；每條來源鏈另外核對', () => {
  assert.deepEqual(pinnedCrossChainProblems(multiConfig([SEP, ARB]), PIN_BOTH), [])
  // 某條來源鏈不符不會擋下整個跨鏈入金
  assert.deepEqual(pinnedCrossChainProblems(multiConfig([SEP, { ...ARB, domain: 9 }]), PIN_BOTH), [])
  assert.equal(pinnedCrossChainProblems(multiConfig([]), PIN_BOTH).length, 1, 'Gateway 沒有回報來源鏈')
})

test('自行入帳：依燒毀交易所在的來源鏈取 domain；沒有這條來源鏈時不拿別條的 domain 去查證明', () => {
  const cfg = multiConfig([SEP, ARB])
  assert.equal(selfSettleConfig(cfg, PIN_BOTH, 421614).sourceDomain, 3)
  assert.equal(selfSettleConfig(cfg, PIN_BOTH, 11155111).sourceDomain, 0)
  assert.equal(selfSettleConfig(cfg, PIN_BOTH, null).sourceChainId, 11155111, '沒有指定時用第一條')
  assert.equal(selfSettleConfig(cfg, null, 421614).origin, 'gateway')
  // Gateway 停機：用釘選值
  const offline = selfSettleConfig(null, PIN_BOTH, 421614)
  assert.deepEqual([offline.origin, offline.sourceChainId, offline.sourceDomain], ['pinned', 421614, 3])
  assert.equal(selfSettleConfig(null, PIN_BOTH, 10), null)
  assert.equal(selfSettleConfig(cfg, null, 10), null)
  // Gateway 回報的 domain 與釘選不同：改用釘選值，不用 Gateway 的
  const fallback = selfSettleConfig(multiConfig([SEP, { ...ARB, domain: 9 }]), PIN_BOTH, 421614)
  assert.deepEqual([fallback.origin, fallback.sourceDomain], ['pinned', 3])
  // 沒有釘選、Gateway 回報的 domain 與 Circle 公布的不同：沒有可信的參數
  assert.equal(selfSettleConfig(multiConfig([SEP, { ...ARB, domain: 9 }]), null, 421614), null)
})
