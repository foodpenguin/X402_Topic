import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizePolicy } from '../agent-policy.ts'
import { buildPolicyInput, defaultPolicyForm, providerQuickPicks, usdcInputOf } from '../mandate-policy-form.ts'

const P1 = '0x00000000000000000000000000000000000000C3'
const P2 = '0xabcdef0123456789abcdef0123456789abcdef01'

test('usdcInputOf：最小單位轉成表單輸入，去掉小數尾端的 0', () => {
  assert.equal(usdcInputOf('1000000'), '1')
  assert.equal(usdcInputOf('1500000'), '1.5')
  assert.equal(usdcInputOf('1'), '0.000001')
  assert.equal(usdcInputOf('5000000'), '5')
})

test('預設值：沿用計畫的預設政策，單次價格與單張圈存上限不超過委託的單張上限', () => {
  const small = defaultPolicyForm({ maxPerLock: '1000000' })
  assert.deepEqual(small, {
    providers: [],
    maxIssuedPerHour: '20',
    maxIssuedPerProviderPerHour: '5',
    maxPricePerCallUsdc: '1',
    maxCallsPerDay: '100',
    maxCapPerCredentialUsdc: '1', // 預設 5，被單張上限 1 壓低
  })
  const big = defaultPolicyForm({ maxPerLock: '20000000' })
  assert.equal(big.maxCapPerCredentialUsdc, '5')
  assert.equal(big.maxPricePerCallUsdc, '1')
  const tiny = defaultPolicyForm({ maxPerLock: '250000' })
  assert.equal(tiny.maxPricePerCallUsdc, '0.25')
})

test('預設的表單內容（加上一個供應商）可以直接送出，而且通過與 Gateway 相同的政策正規化', () => {
  const values = { ...defaultPolicyForm({ maxPerLock: '1000000' }), providers: [P1] }
  const built = buildPolicyInput(values)
  assert.equal(built.ok, true)
  const doc = normalizePolicy({ owner: P2, mandateHash: `0x${'11'.repeat(32)}`, version: 1, issuedAt: 1800000000, ...built.input })
  assert.deepEqual(doc.allowedProviders, [P1])
  assert.equal(doc.agent.maxPricePerCall, '1000000')
  assert.deepEqual(doc.agent.exactHosts, [])
})

test('有現行政策時以它為起點，exactHosts 沿用', () => {
  const current = normalizePolicy({
    owner: P2,
    mandateHash: `0x${'11'.repeat(32)}`,
    version: 3,
    issuedAt: 1800000000,
    allowedProviders: [P1],
    maxIssuedPerHour: 7,
    maxIssuedPerProviderPerHour: 2,
    agent: { maxPricePerCall: '250000', exactHosts: ['api.example.com'], maxCallsPerDay: 33, threshold: { maxCapPerCredential: '2000000' } },
  })
  const values = defaultPolicyForm({ maxPerLock: '1000000', current })
  assert.deepEqual(values, { providers: [P1], maxIssuedPerHour: '7', maxIssuedPerProviderPerHour: '2', maxPricePerCallUsdc: '0.25', maxCallsPerDay: '33', maxCapPerCredentialUsdc: '2' })
  const built = buildPolicyInput(values, { exactHosts: current.agent.exactHosts })
  assert.deepEqual(built.input.agent.exactHosts, ['api.example.com'])
  assert.equal(built.input.agent.maxPricePerCall, '250000')
})

test('逐欄檢查：供應商、張數、價格、次數、圈存上限', () => {
  const ok = { ...defaultPolicyForm({ maxPerLock: '1000000' }), providers: [P1] }
  const problem = (patch) => {
    const r = buildPolicyInput({ ...ok, ...patch })
    return r.ok ? 'ok' : r.problem
  }
  assert.equal(problem({}), 'ok')
  assert.equal(problem({ providers: ['0x1234'] }), 'provider_invalid')
  assert.equal(problem({ providers: [P1, 'nope'] }), 'provider_invalid')
  assert.equal(problem({ providers: ['0x0000000000000000000000000000000000000000'] }), 'provider_zero')
  assert.equal(problem({ providers: Array.from({ length: 101 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`) }), 'too_many_providers')
  assert.equal(problem({ maxIssuedPerHour: '-1' }), 'per_hour')
  assert.equal(problem({ maxIssuedPerHour: '1.5' }), 'per_hour')
  assert.equal(problem({ maxIssuedPerHour: '0' }), 'ok', '0 張合法（等於暫停）')
  assert.equal(problem({ maxIssuedPerProviderPerHour: 'x' }), 'per_provider_hour')
  assert.equal(problem({ maxPricePerCallUsdc: '0' }), 'max_price')
  assert.equal(problem({ maxPricePerCallUsdc: '1.1234567' }), 'max_price')
  assert.equal(problem({ maxCallsPerDay: '0' }), 'max_calls')
  assert.equal(problem({ maxCallsPerDay: '1000001' }), 'max_calls')
  assert.equal(problem({ maxCapPerCredentialUsdc: '' }), 'max_cap')
})

test('供應商去重（大小寫不同的同一位址）並轉 EIP-55；空清單合法（等於停用）', () => {
  const values = { ...defaultPolicyForm({ maxPerLock: '1000000' }), providers: [P2, P2.toUpperCase().replace('0X', '0x'), P1] }
  // 全大寫的十六進位在 EIP-55 的混合大小寫檢查下仍視為合法（與 ethers 相同）
  const built = buildPolicyInput(values)
  assert.equal(built.ok, true)
  assert.equal(built.input.allowedProviders.length, 2)
  assert.equal(buildPolicyInput({ ...values, providers: [] }).ok, true)
})

test('供應商快速選取：只取白名單的地址項目，去重，網址項目略過', () => {
  const entries = [
    { id: '1', kind: 'address', value: P1, label: '甲', createdAt: '' },
    { id: '2', kind: 'url', value: 'api.example.com', label: '乙', createdAt: '' },
    { id: '3', kind: 'address', value: P1.toLowerCase(), label: '丙', createdAt: '' },
    { id: '4', kind: 'address', value: 'bad', label: '丁', createdAt: '' },
    { id: '5', kind: 'address', value: P2, label: '', createdAt: '' },
  ]
  const picks = providerQuickPicks(entries)
  assert.deepEqual(picks.map((p) => p.label), ['甲', ''])
  assert.equal(picks[0].address, P1)
})
