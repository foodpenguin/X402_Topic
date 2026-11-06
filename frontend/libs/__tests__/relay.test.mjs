// 代送請求的共用輪詢（F-9）與代送確認後的收據等待（F-5）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRelayRequest } from '../api/funds.ts'
import { RELAY_FAILED_STATUSES, pollRelay, sameAddress, waitForRelayedReceipt, watchRelayFinality } from '../relay.ts'

const USER = '0x1111111111111111111111111111111111111111'
const TX = '0x' + '22'.repeat(32)

const relay = (status, over = {}) =>
  parseRelayRequest({
    id: '9b2f7d1e-0000-4000-8000-000000000000',
    kind: 'WITHDRAW',
    status,
    account: USER,
    amount: '1000000',
    fee: '0',
    netAmount: '1000000',
    txHash: null,
    ...over,
  })

function clock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => { t += ms } }
}

test('sameAddress：不分大小寫；非字串一律不相等', () => {
  assert.equal(sameAddress('0xAbC', '0xaBc'), true)
  assert.equal(sameAddress(null, null), false)
  assert.equal(sameAddress('0x1', undefined), false)
})

test('pollRelay：網路錯誤只是這次沒查到；CONFIRMED 結束；每次更新都通知', async () => {
  const c = clock()
  const answers = [new Error('network'), relay('QUEUED'), relay('SENT', { txHash: TX }), relay('CONFIRMED', { txHash: TX })]
  const seen = []
  const outcome = await pollRelay({
    fetch: async () => {
      const next = answers.shift()
      if (next instanceof Error) throw next
      return next
    },
    onUpdate: (r) => seen.push(r.status),
    sleep: c.sleep,
    now: c.now,
  })
  assert.equal(outcome.kind, 'confirmed')
  assert.equal(outcome.request.txHash, TX)
  assert.deepEqual(seen, ['QUEUED', 'SENT', 'CONFIRMED'])
})

test('pollRelay：FAILED／EXPIRED／CANCELLED 是終態；逾時回傳最後已知的狀態（結果未知，不是失敗）', async () => {
  assert.deepEqual([...RELAY_FAILED_STATUSES], ['FAILED', 'EXPIRED', 'CANCELLED'])
  for (const status of RELAY_FAILED_STATUSES) {
    const c = clock()
    const outcome = await pollRelay({ fetch: async () => relay(status), sleep: c.sleep, now: c.now })
    assert.equal(outcome.kind, 'failed', status)
  }
  const c = clock()
  const initial = relay('QUEUED')
  const timeout = await pollRelay({ fetch: async () => { throw new Error('down') }, initial, timeoutMs: 20_000, intervalMs: 4_000, sleep: c.sleep, now: c.now })
  assert.equal(timeout.kind, 'timeout')
  assert.equal(timeout.request, initial)
})

test('pollRelay：自訂完成條件（出金要等到有交易雜湊）', async () => {
  const c = clock()
  const answers = [relay('CONFIRMED'), relay('CONFIRMED', { txHash: TX })]
  const outcome = await pollRelay({
    fetch: async () => answers.shift() ?? relay('CONFIRMED', { txHash: TX }),
    isDone: (r) => r.status === 'CONFIRMED' && r.txHash !== null,
    sleep: c.sleep,
    now: c.now,
  })
  assert.equal(outcome.kind, 'confirmed')
  assert.equal(outcome.request.txHash, TX)
})

test('pollRelay：中止後不再查詢，回傳 timeout', async () => {
  const c = clock()
  const controller = new AbortController()
  let calls = 0
  const outcome = await pollRelay({
    fetch: async () => {
      calls++
      if (calls === 2) controller.abort()
      return relay('SENT', { txHash: TX })
    },
    sleep: c.sleep,
    now: c.now,
    signal: controller.signal,
  })
  assert.equal(outcome.kind, 'timeout')
  assert.equal(calls, 2)
})

const TX2 = '0x' + '33'.repeat(32)

test('watchRelayFinality：finality 前被重組、以同一份授權重送時，改追蹤新的交易雜湊；finalized 才結束（§13.4）', async () => {
  const c = clock()
  const answers = [
    relay('CONFIRMED', { txHash: TX }),
    relay('QUEUED'),
    relay('SENT', { txHash: TX2 }),
    relay('CONFIRMED', { txHash: TX2 }),
    relay('CONFIRMED', { txHash: TX2 }),
    relay('CONFIRMED', { txHash: TX2, finalized: true }),
  ]
  const replaced = []
  const outcome = await watchRelayFinality({
    fetch: async () => answers.shift(),
    txHash: TX,
    onReplaced: (hash) => replaced.push(hash),
    sleep: c.sleep,
    now: c.now,
  })
  assert.deepEqual(outcome, { kind: 'finalized', txHash: TX2 })
  assert.deepEqual(replaced, [TX2], 'each new hash is handed over once')
  assert.equal(answers.length, 0)
})

test('watchRelayFinality：沒有被重組就直接 finalized；重組後授權逾期是 failed；查不到是 timeout', async () => {
  let c = clock()
  const replaced = []
  const ok = await watchRelayFinality({ fetch: async () => relay('CONFIRMED', { txHash: TX.toUpperCase().replace('0X', '0x'), finalized: true }), txHash: TX, onReplaced: (h) => replaced.push(h), sleep: c.sleep, now: c.now })
  assert.equal(ok.kind, 'finalized')
  assert.deepEqual(replaced, [], 'hash comparison ignores case')

  c = clock()
  const answers = [relay('QUEUED'), relay('EXPIRED')]
  const failed = await watchRelayFinality({ fetch: async () => answers.shift(), txHash: TX, onReplaced: () => {}, sleep: c.sleep, now: c.now })
  assert.equal(failed.kind, 'failed')
  assert.equal(failed.request.status, 'EXPIRED')

  c = clock()
  const timeout = await watchRelayFinality({ fetch: async () => { throw new Error('down') }, txHash: TX, onReplaced: () => {}, timeoutMs: 20_000, sleep: c.sleep, now: c.now })
  assert.deepEqual(timeout, { kind: 'timeout' })
})

test('waitForRelayedReceipt：替身 RPC 前兩次查不到收據，第三次取得（F-5）', async () => {
  let calls = 0
  const sleeps = []
  const reader = {
    getTransactionReceipt: async ({ hash }) => {
      assert.equal(hash, TX)
      calls += 1
      if (calls <= 2) {
        const error = new Error('Transaction receipt could not be found')
        error.name = 'TransactionReceiptNotFoundError'
        throw error
      }
      return { status: 'success', blockNumber: BigInt(42) }
    },
  }
  const receipt = await waitForRelayedReceipt(reader, TX, { attempts: 5, intervalMs: 1_000, sleep: async (ms) => sleeps.push(ms) })
  assert.deepEqual(receipt, { status: 'success', blockNumber: BigInt(42) })
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [1_000, 1_000])
})

test('waitForRelayedReceipt：節點一直查不到時回傳 null（已確認、等待節點同步），不拋出', async () => {
  let calls = 0
  const reader = { getTransactionReceipt: async () => { calls += 1; throw new Error('not found') } }
  assert.equal(await waitForRelayedReceipt(reader, TX, { attempts: 3, sleep: async () => {} }), null)
  assert.equal(calls, 3)
})
