// 審查 R-9、第二輪審查 S-8：Exit 頁讀取被挑戰的項目時合併呼叫（Multicall3），避免項目多時被公開 RPC 限流。
//   - 所有批次（含逐筆補讀）以同一個 blockNumber 讀取，不會混到不同區塊的狀態
//   - 只有失敗的那一批改成逐筆讀取；逐筆時每個項目的兩個呼叫並行，同時處理的項目數與修改前相同（10）
//   - 鏈上是否有 Multicall3 依 chainId 快取
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readChallengeItems, MULTICALL3, _resetMulticallCache } from '../exit-read.ts'

const EXIT_MANAGER = '0x00000000000000000000000000000000000000e1'
const VAULT = '0x00000000000000000000000000000000000000a1'
const BLOCK = 123456n
const ids = (n) => Array.from({ length: n }, (_, i) => '0x' + (i + 1).toString(16).padStart(64, '0'))
const infoOf = (id) => ({ cap: BigInt(id) * 10n, settleDeadline: BigInt(id) + 1000n })
const settledOf = (id) => BigInt(id) % 3n === 0n

function fakeReader({ multicall = true, failBatches = [], chainId = 84532 } = {}) {
  const calls = { multicall: 0, readContract: 0, getCode: 0, inFlight: 0, maxInFlight: 0, blocks: new Set(), multicallSizes: [] }
  const answer = (c) => (c.functionName === 'getChallengeInfo' ? infoOf(c.args[1]) : settledOf(c.args[0]))
  return {
    calls,
    chain: { id: chainId },
    async getBlockNumber() {
      return BLOCK
    },
    async getCode({ address }) {
      calls.getCode++
      return multicall && address.toLowerCase() === MULTICALL3.toLowerCase() ? '0x6080' : undefined
    },
    async multicall({ contracts, multicallAddress, allowFailure, blockNumber }) {
      calls.multicall++
      calls.blocks.add(blockNumber)
      calls.multicallSizes.push(contracts.length / 2)
      assert.equal(multicallAddress, MULTICALL3)
      assert.equal(allowFailure, false)
      if (failBatches.includes(calls.multicall)) throw new Error('response too large')
      return contracts.map(answer)
    },
    async readContract(c) {
      calls.readContract++
      calls.blocks.add(c.blockNumber)
      calls.inFlight++
      calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight)
      await new Promise((r) => setTimeout(r, 2))
      calls.inFlight--
      return answer(c)
    },
  }
}

function check(items, list) {
  assert.equal(items.length, list.length)
  for (const [i, it] of items.entries()) {
    assert.equal(it.macaroonId, list[i])
    assert.equal(it.cap, infoOf(list[i]).cap)
    assert.equal(it.settleDeadline, Number(infoOf(list[i]).settleDeadline))
    assert.equal(it.settled, settledOf(list[i]))
  }
}

test('R-9：有 Multicall3 時以少數幾次合併呼叫讀完 450 個項目（每次最多 100 個），不逐筆呼叫', async () => {
  _resetMulticallCache()
  const reader = fakeReader()
  const list = ids(450)
  const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
  check(items, list)
  assert.equal(reader.calls.multicall, 5)
  assert.equal(reader.calls.readContract, 0)
})

test('S-8：所有批次以同一個 blockNumber 讀取', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ failBatches: [2] })
  await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: ids(250) })
  assert.deepEqual([...reader.calls.blocks], [BLOCK], 'multicall batches and the per-item fallback all pin the same block')
})

test('S-8：第 5 批失敗時只重讀該批（逐筆），其餘批次的結果保留', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ failBatches: [5] })
  const list = ids(450)
  const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
  check(items, list)
  assert.equal(reader.calls.multicall, 5)
  assert.equal(reader.calls.readContract, 100, 'only the 50 items of the failed batch were re-read (2 calls each)')
})

test('S-8：沒有 Multicall3（例如本機 anvil）時逐筆讀取：每個項目的兩個呼叫並行，同時處理 10 個項目', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ multicall: false })
  const list = ids(30)
  const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
  check(items, list)
  assert.equal(reader.calls.readContract, 60)
  assert.ok(reader.calls.maxInFlight > 10, `parallel: ${reader.calls.maxInFlight}`)
  assert.ok(reader.calls.maxInFlight <= 20, `bounded: ${reader.calls.maxInFlight}`)
})

test('S-8：鏈上是否有 Multicall3 依 chainId 快取，重新整理時不再多一次 getCode', async () => {
  _resetMulticallCache()
  const a = fakeReader({ chainId: 84532 })
  await readChallengeItems(a, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: ids(3) })
  await readChallengeItems(a, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: ids(3) })
  assert.equal(a.calls.getCode, 1)
  const b = fakeReader({ chainId: 31337, multicall: false })
  await readChallengeItems(b, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: ids(3) })
  await readChallengeItems(b, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: ids(3) })
  assert.equal(b.calls.getCode, 1, 'a different chain is checked once on its own')
  assert.equal(b.calls.multicall, 0)
})
