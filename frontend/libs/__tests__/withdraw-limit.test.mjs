import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withdrawLimit } from '../withdraw-limit.ts'

const n = (x) => BigInt(x)
const base = { available: n(10_000_000), disputeReserved: n(0), locked: n(0), spentUnposted: n(0), withdrawPending: n(0), onChainAvailable: n(10_000_000) }
const lim = (over) => withdrawLimit({ ...base, ...over })

test('帳本與鏈上一致時，上限就是可用減爭議保留', () => {
  const r = lim({ disputeReserved: n(2_000_000), onChainAvailable: n(8_000_000) })
  assert.equal(r.max, n(8_000_000))
  assert.equal(r.limitedByChain, false)
  assert.equal(r.gap, n(0))
})

test('鏈上可動用額要先扣圈存、已消費未上鏈與出金處理中（與 Gateway 相同）', () => {
  // 帳本可用 10；鏈上可動用 12，但其中 1 圈存、1.5 已消費未上鏈、0.5 出金處理中 → 鏈上上限 9
  const r = lim({ onChainAvailable: n(12_000_000), locked: n(1_000_000), spentUnposted: n(1_500_000), withdrawPending: n(500_000) })
  assert.equal(r.chainMax, n(9_000_000))
  assert.equal(r.max, n(9_000_000))
  assert.equal(r.limitedByChain, true)
  assert.equal(r.gap, n(1_000_000))
})

test('收入或入金尚未上鏈：鏈上比帳本少，差額就是要等下一批結算的部分', () => {
  const r = lim({ onChainAvailable: n(6_000_000) })
  assert.equal(r.max, n(6_000_000))
  assert.equal(r.ledgerMax, n(10_000_000))
  assert.equal(r.limitedByChain, true)
  assert.equal(r.gap, n(4_000_000))
})

test('鏈上比帳本多時不放寬上限（帳本仍是上限）', () => {
  const r = lim({ onChainAvailable: n(50_000_000) })
  assert.equal(r.max, n(10_000_000))
  assert.equal(r.limitedByChain, false)
})

test('鏈上讀不到或帳本的保留欄位缺漏時不臆測，退回帳本上限', () => {
  for (const over of [{ onChainAvailable: null }, { spentUnposted: null }, { withdrawPending: null }, { locked: null }]) {
    const r = lim(over)
    assert.equal(r.chainMax, null)
    assert.equal(r.max, n(10_000_000))
    assert.equal(r.limitedByChain, false)
  }
  assert.equal(lim({ available: null }).max, null)
})

test('負數一律截為 0（鏈上被保留的比餘額多、或爭議保留超過可用）', () => {
  assert.equal(lim({ onChainAvailable: n(1_000_000), locked: n(3_000_000) }).max, n(0))
  assert.equal(lim({ disputeReserved: n(20_000_000) }).max, n(0))
})
