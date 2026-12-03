import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { TypedDataNotAllowedError, assertAllowedTypedData } from '../agent-typed-data.ts'
import { agentPolicyTypedData } from '../agent-policy.ts'
import { setCurrentLang } from '../i18n.ts'
import { delegateAcceptanceTypedData, revokeMandateTypedData, spendingMandateTypedData } from '../mandate.ts'
import { FlowError } from '../onchain.ts'
import { authQueryTypedData } from '../protocol.ts'
import { guardTypedData } from '../typed-data-guard.ts'

after(() => setCurrentLang('zh-TW'))

// 支出委託的三種簽名型別通過簽名前的白名單，其餘一律拒絕（AGENT_MANDATE_PLAN_2026-12 第 3、5.3 節）。
const VAULT = '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5'
const OTHER_VAULT = '0x36317f633D2c500c1cD0F2be7C3Cc3dD6c2916A3'
const ROUTER = '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df'
const OWNER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
const DELEGATE = '0x00000000000000000000000000000000000000e5'
const CHAIN = 84532
const PIN = { chainId: CHAIN, vault: VAULT, exitManager: ROUTER, registry: ROUTER, dispute: ROUTER, depositRouter: ROUTER, quoter: null, weth: null, crosschain: null }

const mandate = { owner: OWNER, delegate: DELEGATE, maxPerLock: '1000000', totalCap: '5000000', validAfter: 1800000000, expiresAt: 1800604800, registerBy: 1800003600, salt: `0x${'ab'.repeat(32)}` }
const policyDoc = { owner: OWNER, mandateHash: `0x${'22'.repeat(32)}`, version: 1, issuedAt: 1800000000, allowedProviders: [ROUTER] }

const spending = (vault = VAULT, chainId = CHAIN) => spendingMandateTypedData(chainId, vault, mandate)
const revoke = (vault = VAULT, chainId = CHAIN) => revokeMandateTypedData(chainId, vault, mandate)
const policy = (vault = VAULT, chainId = CHAIN) => agentPolicyTypedData(chainId, vault, policyDoc)

test('三種新型別通過白名單（有釘選）：內容原樣回傳', () => {
  for (const td of [spending(), revoke(), policy()]) assert.equal(guardTypedData(td, {}, PIN), td, td.primaryType)
})

test('沒有釘選時只檢查結構；有釘選時 Vault 或鏈不同就拒絕', () => {
  for (const make of [spending, revoke, policy]) {
    assert.doesNotThrow(() => guardTypedData(make(OTHER_VAULT), {}, null))
    assert.throws(() => guardTypedData(make(OTHER_VAULT), {}, PIN), FlowError)
    assert.throws(() => guardTypedData(make(VAULT, 1), {}, PIN), FlowError)
  }
})

test('DelegateAcceptance 是委派金鑰簽的，主控台不簽：拒絕', () => {
  const td = delegateAcceptanceTypedData(CHAIN, VAULT, `0x${'11'.repeat(32)}`)
  assert.throws(() => assertAllowedTypedData(td), TypedDataNotAllowedError)
  assert.throws(() => guardTypedData(td, {}, PIN), FlowError)
})

test('RevokeMandate：巢狀的 SpendingMandate 必須存在且欄位與規格相同；其他夾帶的型別拒絕', () => {
  const td = revoke()
  const code = (mutated) => {
    try {
      assertAllowedTypedData(mutated)
      return 'ok'
    } catch (e) {
      return e instanceof TypedDataNotAllowedError ? e.code : 'other'
    }
  }
  assert.equal(code(td), 'ok')
  // 缺少巢狀型別
  assert.equal(code({ ...td, types: { RevokeMandate: td.types.RevokeMandate } }), 'fields_mismatch')
  // 巢狀型別的欄位被改（順序、型別、多一個欄位）
  assert.equal(code({ ...td, types: { ...td.types, SpendingMandate: [...td.types.SpendingMandate].reverse() } }), 'fields_mismatch')
  assert.equal(code({ ...td, types: { ...td.types, SpendingMandate: td.types.SpendingMandate.map((f) => (f.name === 'totalCap' ? { name: 'totalCap', type: 'uint96' } : f)) } }), 'fields_mismatch')
  assert.equal(code({ ...td, types: { ...td.types, SpendingMandate: [...td.types.SpendingMandate, { name: 'extra', type: 'address' }] } }), 'fields_mismatch')
  // 外層欄位被改
  assert.equal(code({ ...td, types: { ...td.types, RevokeMandate: [{ name: 'mandate', type: 'bytes32' }] } }), 'fields_mismatch')
  // 其他夾帶的型別
  assert.equal(code({ ...td, types: { ...td.types, Extra: [{ name: 'a', type: 'address' }] } }), 'extra_type')
})

test('SpendingMandate 與 AgentPolicy：不允許夾帶巢狀型別，欄位被改拒絕', () => {
  const sm = spending()
  assert.throws(() => assertAllowedTypedData({ ...sm, types: { ...sm.types, SpendingMandate2: [] } }), (e) => e.code === 'extra_type')
  assert.throws(() => assertAllowedTypedData({ ...sm, types: { SpendingMandate: sm.types.SpendingMandate.slice(0, 7) } }), (e) => e.code === 'fields_mismatch')
  const ap = policy()
  assert.throws(() => assertAllowedTypedData({ ...ap, types: { AgentPolicy: ap.types.AgentPolicy.filter((f) => f.name !== 'policyHash') } }), (e) => e.code === 'fields_mismatch')
  assert.throws(() => assertAllowedTypedData({ ...ap, types: { ...ap.types, SpendingMandate: sm.types.SpendingMandate } }), (e) => e.code === 'extra_type')
})

test('domain 不能互換：AgentPolicy 只能用 Settle402 Agent、委託型別只能用 X402；USDC domain 的型別不能冒用', () => {
  const sm = spending()
  const ap = policy()
  assert.throws(() => assertAllowedTypedData({ ...ap, domain: sm.domain }), (e) => e.code === 'domain_mismatch')
  assert.throws(() => assertAllowedTypedData({ ...sm, domain: ap.domain }), (e) => e.code === 'domain_mismatch')
  assert.throws(() => assertAllowedTypedData({ ...revoke(), domain: ap.domain }), (e) => e.code === 'domain_mismatch')
  assert.throws(() => assertAllowedTypedData({ ...ap, domain: { ...ap.domain, version: '2' } }), (e) => e.code === 'domain_mismatch')
  // 既有型別（USDC domain）不能用 Settle402 Agent 的 domain
  const q = authQueryTypedData({ chainId: CHAIN, vault: VAULT, account: OWNER, macaroonId: '*', timestamp: 1_800_000_000 })
  assert.doesNotThrow(() => assertAllowedTypedData(q))
  assert.throws(() => assertAllowedTypedData({ ...q, domain: ap.domain }), (e) => e.code === 'domain_mismatch')
})
