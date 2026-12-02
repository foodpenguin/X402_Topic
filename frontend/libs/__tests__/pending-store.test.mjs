// 進行中入金的本機紀錄（libs/pending-store.ts）：localStorage、7 天過期、舊版 sessionStorage 搬移。
// 2026-12-02 真人測試 2.5：跨鏈入金送出後關掉分頁，回來不會接續（原本存在 sessionStorage）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PENDING_TTL_MS, clearStored, readStored, writeStored } from '../pending-store.ts'

function memoryStorage() {
  const map = new Map()
  return {
    get length() {
      return map.size
    },
    key: (i) => Array.from(map.keys())[i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  }
}

const KEY = 'x402:crosschain-pending:84532:0xvault:0xabc'
const HASH = '0x' + 'ab'.repeat(32)
const validate = (v) => (v && typeof v.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(v.txHash) ? { txHash: v.txHash } : null)
const legacy = (raw) => validate(JSON.parse(raw))

test('寫入後讀回同一筆；存的是 localStorage（不是 sessionStorage）', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  writeStored(KEY, { txHash: HASH }, { storage: local, now: () => 1000 })
  assert.equal(session.map.size, 0)
  assert.deepEqual(readStored(KEY, { validate, storage: local, legacyStorage: session, now: () => 2000 }), { txHash: HASH })
})

test('超過 7 天視為過期：回傳 null 並移除', () => {
  const local = memoryStorage()
  writeStored(KEY, { txHash: HASH }, { storage: local, now: () => 0 })
  assert.deepEqual(readStored(KEY, { validate, storage: local, legacyStorage: null, now: () => PENDING_TTL_MS }), { txHash: HASH })
  assert.equal(readStored(KEY, { validate, storage: local, legacyStorage: null, now: () => PENDING_TTL_MS + 1 }), null)
  assert.equal(local.map.has(KEY), false)
})

test('時間在未來（本機時鐘被調過）或內容損壞、格式不符時移除，不拋錯', () => {
  const local = memoryStorage()
  writeStored(KEY, { txHash: HASH }, { storage: local, now: () => 10 * 60_000 })
  assert.equal(readStored(KEY, { validate, storage: local, legacyStorage: null, now: () => 0 }), null)
  assert.equal(local.map.has(KEY), false)
  local.setItem(KEY, '{not json')
  assert.equal(readStored(KEY, { validate, storage: local, legacyStorage: null }), null)
  assert.equal(local.map.has(KEY), false)
  writeStored(KEY, { txHash: 'nope' }, { storage: local })
  assert.equal(readStored(KEY, { validate, storage: local, legacyStorage: null }), null)
  assert.equal(local.map.has(KEY), false)
})

test('舊版 sessionStorage 的紀錄讀到時搬到 localStorage，並從 sessionStorage 移除', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  session.setItem(KEY, JSON.stringify({ txHash: HASH, sourceChainId: 11155111 }))
  assert.deepEqual(readStored(KEY, { validate, legacy, storage: local, legacyStorage: session, now: () => 5 }), { txHash: HASH })
  assert.equal(session.map.has(KEY), false)
  assert.equal(JSON.parse(local.getItem(KEY)).savedAt, 5)
  // 之後只讀 localStorage
  assert.deepEqual(readStored(KEY, { validate, legacy, storage: local, legacyStorage: session, now: () => 6 }), { txHash: HASH })
})

test('沒有提供舊格式時不讀 sessionStorage；舊紀錄格式不符時只移除', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  session.setItem(KEY, JSON.stringify({ txHash: HASH }))
  assert.equal(readStored(KEY, { validate, storage: local, legacyStorage: session }), null)
  assert.equal(session.map.has(KEY), true)
  session.setItem(KEY, 'garbage')
  assert.equal(readStored(KEY, { validate, legacy: () => null, storage: local, legacyStorage: session }), null)
  assert.equal(session.map.has(KEY), false)
  assert.equal(local.map.size, 0)
})

test('不同地址的鍵互不影響；clearStored 同時移除新舊兩處', () => {
  const local = memoryStorage()
  const session = memoryStorage()
  const other = KEY.replace('0xabc', '0xdef')
  writeStored(KEY, { txHash: HASH }, { storage: local })
  writeStored(other, { txHash: HASH }, { storage: local })
  session.setItem(KEY, 'legacy')
  clearStored(KEY, { storage: local, legacyStorage: session })
  assert.equal(local.map.has(KEY), false)
  assert.equal(session.map.has(KEY), false)
  assert.equal(local.map.has(other), true)
})

test('儲存空間不可用（null 或丟出例外）時不拋錯', () => {
  const broken = { length: 0, key: () => null, getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
  assert.doesNotThrow(() => writeStored(KEY, { txHash: HASH }, { storage: broken }))
  assert.equal(readStored(KEY, { validate, storage: broken, legacyStorage: broken }), null)
  assert.doesNotThrow(() => clearStored(KEY, { storage: broken, legacyStorage: broken }))
  assert.equal(readStored(KEY, { validate, storage: null, legacyStorage: null }), null)
})
