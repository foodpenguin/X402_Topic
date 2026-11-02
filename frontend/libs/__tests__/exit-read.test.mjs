// 審查 R-9、第二輪審查 S-8、第三輪審查 T-7／T-8／T-10：Exit 頁的鏈上讀取。
//   - 被挑戰的項目合併呼叫（Multicall3），避免項目多時被公開 RPC 限流；只有失敗的那一批改成逐筆讀取
//   - 逐筆讀取時同時最多 4 個 eth_call（T-10）
//   - Exit、可用餘額、挑戰上限與清單、MAX_RELEASE_ITEMS 與每個項目都在同一個區塊讀取（T-8）
//   - 節點沒有釘選的區塊（header not found／block not found／unknown block）時整組改讀 head − 2；仍失敗則讀 latest 並標示不一致（T-7）
//   - 鏈上是否有 Multicall3 依 chainId 快取
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readChallengeItems, readExitSnapshot, isUnknownBlockError, MULTICALL3, FALLBACK_IN_FLIGHT, _resetMulticallCache } from '../exit-read.ts'

const EXIT_MANAGER = '0x00000000000000000000000000000000000000e1'
const VAULT = '0x00000000000000000000000000000000000000a1'
const BLOCK = 123456n
const ids = (n) => Array.from({ length: n }, (_, i) => '0x' + (i + 1).toString(16).padStart(64, '0'))
const infoOf = (id) => ({ cap: BigInt(id) * 10n, settleDeadline: BigInt(id) + 1000n })
const settledOf = (id) => BigInt(id) % 3n === 0n

/**
 * RPC 的替身。knownUpTo：節點只有到這個高度的區塊（之後的回 header not found，模擬公開 RPC 背後落後的節點）；
 * unknownMessage：節點對沒有的區塊回的訊息（geth、reth、anvil 各不相同）
 */
function fakeReader({ multicall = true, failBatches = [], chainId = 84532, knownUpTo = null, unknownMessage = 'header not found', challenged = [] } = {}) {
  const calls = { multicall: 0, readContract: 0, getCode: 0, inFlight: 0, maxInFlight: 0, blocks: new Set(), multicallSizes: [], byFunction: {} }
  const missing = (blockNumber) => knownUpTo !== null && blockNumber !== undefined && blockNumber > knownUpTo
  const unknown = () => Object.assign(new Error('RPC Request failed.'), { details: unknownMessage, shortMessage: 'RPC Request failed.' })
  const answer = (c) => {
    switch (c.functionName) {
      case 'getChallengeInfo':
        return infoOf(c.args[1])
      case 'isSettled':
        return settledOf(c.args[0])
      case 'getExit':
        return { exitId: 7n, amount: 5_000000n, claimable: 5_000000n, requestedAt: 1000n, claimableAt: 9000n, status: 1 }
      case 'getExitWindow':
        return 8000n
      case 'getAvailableBalance':
        return 9_000000n
      case 'getOutstandingChallenged':
        return 123n
      case 'getChallengedIds':
        return challenged
      case 'MAX_RELEASE_ITEMS':
        return 500n
      default:
        throw new Error('unexpected ' + c.functionName)
    }
  }
  return {
    calls,
    chain: { id: chainId },
    async getBlockNumber() {
      return BLOCK
    },
    // latest 一定讀得到（高度來自較新的節點）；釘選的區塊才可能落在還沒有它的節點上
    async getBlock(args) {
      const number = args?.blockNumber ?? BLOCK
      if (args?.blockNumber !== undefined && missing(number)) throw unknown()
      return { number, timestamp: 1_800_000_000n + number }
    },
    async getCode({ address }) {
      calls.getCode++
      return multicall && address.toLowerCase() === MULTICALL3.toLowerCase() ? '0x6080' : undefined
    },
    async multicall({ contracts, multicallAddress, allowFailure, blockNumber }) {
      calls.multicall++
      calls.blocks.add(blockNumber)
      if (missing(blockNumber)) throw unknown()
      calls.multicallSizes.push(contracts.length / 2)
      assert.equal(multicallAddress, MULTICALL3)
      assert.equal(allowFailure, false)
      if (failBatches.includes(calls.multicall)) throw new Error('response too large')
      return contracts.map(answer)
    },
    async readContract(c) {
      calls.readContract++
      calls.blocks.add(c.blockNumber)
      calls.byFunction[c.functionName] = [...(calls.byFunction[c.functionName] || []), c.blockNumber]
      if (missing(c.blockNumber)) throw unknown()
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

test('T-10：沒有 Multicall3（例如本機 anvil）時逐筆讀取：並行，但同時最多 4 個 eth_call', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ multicall: false })
  const list = ids(30)
  const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
  check(items, list)
  assert.equal(reader.calls.readContract, 60)
  assert.equal(FALLBACK_IN_FLIGHT, 4)
  assert.ok(reader.calls.maxInFlight > 1, `parallel: ${reader.calls.maxInFlight}`)
  assert.ok(reader.calls.maxInFlight <= 4, `at most 4 eth_call in flight: ${reader.calls.maxInFlight}`)
})

test('T-10：某一批合併呼叫失敗、改為逐筆讀取時，同樣最多 4 個 eth_call 同時進行', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ failBatches: [1] })
  const list = ids(100)
  check(await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list }), list)
  assert.equal(reader.calls.readContract, 200)
  assert.ok(reader.calls.maxInFlight <= 4, `bounded: ${reader.calls.maxInFlight}`)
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

// ── 第三輪審查 T-7、T-8：整個 Exit 狀態在同一個區塊讀取 ─────────────

const isMissingFunction = () => false
const snapshot = (reader) => readExitSnapshot(reader, { exitManager: EXIT_MANAGER, vault: VAULT, account: '0x00000000000000000000000000000000000000c1', maxItems: 500, isMissingFunction })

test('T-8：getExit、getExitWindow、可用餘額、挑戰上限與清單、MAX_RELEASE_ITEMS 與每個項目都以同一個區塊讀取', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ challenged: ids(5) })
  const s = await snapshot(reader)
  assert.equal(s.consistent, true)
  assert.equal(s.blockNumber, BLOCK)
  for (const fn of ['getExit', 'getExitWindow', 'getAvailableBalance', 'getOutstandingChallenged', 'getChallengedIds', 'MAX_RELEASE_ITEMS']) {
    assert.deepEqual(reader.calls.byFunction[fn], [BLOCK], `${fn} pinned to the same block`)
  }
  assert.deepEqual([...reader.calls.blocks], [BLOCK], 'items too')
  assert.equal(s.blockTimestamp, Number(1_800_000_000n + BLOCK), 'the chain time comes from the same block')
  check(s.items, ids(5))
})

for (const message of ['header not found', 'block not found: hash 0xabc', 'unknown block']) {
  test(`T-7：節點沒有釘選的區塊（${message}）時，整組改以 head − 2 重讀一次，仍是同一個區塊`, async () => {
    _resetMulticallCache()
    const reader = fakeReader({ challenged: ids(3), knownUpTo: BLOCK - 2n, unknownMessage: message })
    const s = await snapshot(reader)
    assert.equal(s.consistent, true)
    assert.equal(s.blockNumber, BLOCK - 2n)
    for (const fn of ['getExit', 'getExitWindow', 'getAvailableBalance', 'getOutstandingChallenged', 'getChallengedIds', 'MAX_RELEASE_ITEMS']) {
      assert.equal(reader.calls.byFunction[fn].at(-1), BLOCK - 2n, `${fn} re-read at head - 2`)
    }
    assert.equal(s.blockTimestamp, Number(1_800_000_000n + BLOCK - 2n))
    check(s.items, ids(3))
  })
}

test('T-7：head − 2 也沒有時改讀 latest（不帶 blockNumber），並標示資料可能不在同一個區塊', async () => {
  _resetMulticallCache()
  const reader = fakeReader({ challenged: ids(3), knownUpTo: BLOCK - 5n })
  const s = await snapshot(reader)
  assert.equal(s.consistent, false)
  assert.equal(s.blockNumber, null)
  for (const fn of ['getExit', 'getAvailableBalance', 'getChallengedIds']) assert.equal(reader.calls.byFunction[fn].at(-1), undefined, `${fn} read at latest`)
  check(s.items, ids(3))
})

test('T-7：其他錯誤（例如 RPC 斷線）不觸發退回，原樣拋出', async () => {
  _resetMulticallCache()
  const reader = fakeReader()
  reader.readContract = async () => {
    throw new Error('fetch failed')
  }
  await assert.rejects(() => snapshot(reader), /fetch failed/)
  assert.equal(isUnknownBlockError(new Error('fetch failed')), false)
  assert.equal(isUnknownBlockError(Object.assign(new Error('x'), { cause: { details: 'header not found' } })), true)
})
