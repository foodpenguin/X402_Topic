// 審查 R-9：Exit 頁讀取被挑戰的項目時合併呼叫（Multicall3），避免項目多時被公開 RPC 限流；沒有 Multicall3 的鏈逐筆讀取並限制同時呼叫數。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readChallengeItems, MULTICALL3 } from '../exit-read.ts'

const EXIT_MANAGER = '0x00000000000000000000000000000000000000e1'
const VAULT = '0x00000000000000000000000000000000000000a1'
const ids = (n) => Array.from({ length: n }, (_, i) => '0x' + (i + 1).toString(16).padStart(64, '0'))
const infoOf = (id) => ({ cap: BigInt(id) * 10n, settleDeadline: BigInt(id) + 1000n })
const settledOf = (id) => BigInt(id) % 3n === 0n

function fakeReader({ multicall = true, failMulticall = false } = {}) {
  const calls = { multicall: 0, readContract: 0, getCode: 0, inFlight: 0, maxInFlight: 0 }
  const answer = (c) => (c.functionName === 'getChallengeInfo' ? infoOf(c.args[1]) : settledOf(c.args[0]))
  return {
    calls,
    async getCode({ address }) {
      calls.getCode++
      return multicall && address.toLowerCase() === MULTICALL3.toLowerCase() ? '0x6080' : undefined
    },
    async multicall({ contracts, multicallAddress, allowFailure }) {
      calls.multicall++
      assert.equal(multicallAddress, MULTICALL3)
      assert.equal(allowFailure, false)
      if (failMulticall) throw new Error('method not supported')
      return contracts.map(answer)
    },
    async readContract(c) {
      calls.readContract++
      calls.inFlight++
      calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight)
      await new Promise((r) => setTimeout(r, 1))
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
  const reader = fakeReader()
  const list = ids(450)
  const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
  check(items, list)
  assert.equal(reader.calls.multicall, 5)
  assert.equal(reader.calls.readContract, 0)
})

test('R-9：鏈上沒有 Multicall3（例如本機 anvil）或合併呼叫失敗時逐筆讀取，同時最多 4 個呼叫', async () => {
  for (const opts of [{ multicall: false }, { failMulticall: true }]) {
    const reader = fakeReader(opts)
    const list = ids(30)
    const items = await readChallengeItems(reader, { exitManager: EXIT_MANAGER, vault: VAULT, exitId: 7n, ids: list })
    check(items, list)
    assert.equal(reader.calls.readContract, 60)
    assert.ok(reader.calls.maxInFlight <= 4, `max in flight ${reader.calls.maxInFlight}`)
  }
})
