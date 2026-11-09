import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ARBITRATION_PERIOD_SEC, CHAIN_DISPUTE_STATUSES, disputeActionProblem } from '../protocol.ts'

const USER = '0x1111111111111111111111111111111111111111'
const PROV = '0x2222222222222222222222222222222222222222'
const OTHER = '0x3333333333333333333333333333333333333333'
const DEADLINE = 1_800_000_000
const chain = (over = {}) => ({ exists: true, status: 1, evidenceDeadline: DEADLINE, providerResponded: false, user: USER, provider: PROV, ...over })
const ok = (action, c, now, caller = USER) => disputeActionProblem(action, c, now, caller) === null

test('鏈上狀態順序與合約 DisputeStatus 相同；證據期是 1', () => {
  assert.deepEqual([...CHAIN_DISPUTE_STATUSES], ['OPENED', 'EVIDENCE_PERIOD', 'ARBITRATION', 'RESOLVED', 'REJECTED', 'AUTO_RESOLVED', 'TIMED_OUT'])
})

test('鏈上已結案或不存在時，三個操作都不能送（Gateway 的鏡像可能落後）', () => {
  for (const action of ['evidence', 'auto', 'timeout']) {
    assert.match(disputeActionProblem(action, chain({ exists: false }), DEADLINE + 10, USER), /沒有這筆爭議/)
    for (const status of [0, 2, 3, 4, 5, 6]) {
      const msg = disputeActionProblem(action, chain({ status, providerResponded: true }), DEADLINE + ARBITRATION_PERIOD_SEC + 10, PROV)
      assert.match(msg, new RegExp(CHAIN_DISPUTE_STATUSES[status]))
    }
  }
})

test('提交證據：證據期截止那一秒仍可以，之後不行；只有當事人可以', () => {
  assert.equal(ok('evidence', chain(), DEADLINE, PROV), true)
  assert.equal(ok('evidence', chain(), DEADLINE, USER), true)
  assert.equal(ok('evidence', chain(), DEADLINE + 1, PROV), false)
  assert.equal(ok('evidence', chain(), DEADLINE, OTHER), false)
  assert.equal(ok('evidence', chain(), DEADLINE, PROV.toUpperCase().replace('0X', '0x')), true)
  assert.equal(ok('evidence', chain(), DEADLINE, null), false)
})

test('全額退款：證據期過後、供應商沒有在鏈上回應才可以', () => {
  assert.equal(ok('auto', chain(), DEADLINE), false)
  assert.equal(ok('auto', chain(), DEADLINE + 1), true)
  // 鏡像說供應商沒回應，但鏈上已回應：擋下
  assert.match(disputeActionProblem('auto', chain({ providerResponded: true }), DEADLINE + 1, USER), /已在鏈上提交證據/)
  // 任何人都能觸發
  assert.equal(ok('auto', chain(), DEADLINE + 1, OTHER), true)
})

test('逾時結案：供應商已回應，且證據期截止 + 7 天之後才可以', () => {
  const responded = chain({ providerResponded: true })
  assert.equal(ok('timeout', responded, DEADLINE + ARBITRATION_PERIOD_SEC), false)
  assert.equal(ok('timeout', responded, DEADLINE + ARBITRATION_PERIOD_SEC + 1), true)
  assert.match(disputeActionProblem('timeout', chain(), DEADLINE + ARBITRATION_PERIOD_SEC + 1, USER), /autoResolve/)
  assert.equal(ok('timeout', responded, DEADLINE + ARBITRATION_PERIOD_SEC + 1, OTHER), true)
})
