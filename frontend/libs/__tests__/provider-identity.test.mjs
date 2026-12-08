import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ApiError, buildHttpError } from '../api/errors.ts'
import {
  NONE_TTL_MS,
  PROVIDER_TTL_MS,
  clearCachedIdentity,
  lookupProviderIdentity,
  providerIdentityKey,
  readCachedIdentity,
  writeCachedIdentity,
} from '../provider-identity.ts'

const ADDR = '0xAbCdEf0000000000000000000000000000000001'
const headers = { get: () => null }

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  }
}

test('快取鍵含 chainId 與小寫位址：換鏈、換帳戶各自獨立', () => {
  assert.equal(providerIdentityKey(84532, ADDR), `settle402:provider-identity:84532:${ADDR.toLowerCase()}`)
  const storage = memoryStorage()
  writeCachedIdentity(storage, 84532, ADDR, 'provider', 1000)
  assert.equal(readCachedIdentity(storage, 84532, ADDR.toLowerCase(), 2000), 'provider')
  assert.equal(readCachedIdentity(storage, 31337, ADDR, 2000), null)
  assert.equal(readCachedIdentity(storage, 84532, '0x0000000000000000000000000000000000000002', 2000), null)
})

test('快取有效期：供應商 10 分鐘，不是供應商 1 分鐘；過期、時間在未來都視為沒有', () => {
  const storage = memoryStorage()
  writeCachedIdentity(storage, 1, ADDR, 'provider', 0)
  assert.equal(readCachedIdentity(storage, 1, ADDR, PROVIDER_TTL_MS - 1), 'provider')
  assert.equal(readCachedIdentity(storage, 1, ADDR, PROVIDER_TTL_MS), null)
  writeCachedIdentity(storage, 1, ADDR, 'none', 0)
  assert.equal(readCachedIdentity(storage, 1, ADDR, NONE_TTL_MS - 1), 'none')
  assert.equal(readCachedIdentity(storage, 1, ADDR, NONE_TTL_MS), null)
  assert.equal(readCachedIdentity(storage, 1, ADDR, -5), null)
})

test('快取內容壞掉或沒有儲存空間時不出錯，視為沒有快取', () => {
  const key = providerIdentityKey(1, ADDR)
  for (const raw of ['', 'not json', 'null', '[]', '{"status":"unknown","at":1}', '{"status":"provider"}', '{"status":"provider","at":"1"}']) {
    assert.equal(readCachedIdentity(memoryStorage({ [key]: raw }), 1, ADDR, 2), null, raw)
  }
  const blocked = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('blocked')
    },
    removeItem: () => {
      throw new Error('blocked')
    },
  }
  assert.equal(readCachedIdentity(blocked, 1, ADDR, 2), null)
  assert.doesNotThrow(() => writeCachedIdentity(blocked, 1, ADDR, 'none', 2))
  assert.doesNotThrow(() => clearCachedIdentity(blocked, 1, ADDR))
  assert.equal(readCachedIdentity(null, 1, ADDR, 2), null)
  assert.doesNotThrow(() => writeCachedIdentity(null, 1, ADDR, 'none', 2))
})

test('clearCachedIdentity：清掉之後重新判斷', () => {
  const storage = memoryStorage()
  writeCachedIdentity(storage, 1, ADDR, 'none', 0)
  clearCachedIdentity(storage, 1, ADDR)
  assert.equal(readCachedIdentity(storage, 1, ADDR, 1), null)
})

test('lookupProviderIdentity：找到＝供應商；404 且錯誤碼 40402＝不是供應商', async () => {
  assert.equal(await lookupProviderIdentity(async () => ({ address: ADDR })), 'provider')
  const notRegistered = buildHttpError(404, { code: 40402, message: 'provider not found', requestId: 'r' }, headers)
  assert.equal(await lookupProviderIdentity(async () => Promise.reject(notRegistered)), 'none')
})

test('lookupProviderIdentity：其他錯誤不下結論（拋出），不會被當成「不是供應商」', async () => {
  const errors = [
    buildHttpError(404, null, headers), // API 位址設錯也會 404
    buildHttpError(404, { code: 40400 }, headers),
    buildHttpError(500, { code: 50000 }, headers),
    buildHttpError(429, { code: 42901 }, headers),
    new ApiError({ kind: 'network' }),
    new ApiError({ kind: 'timeout' }),
  ]
  for (const error of errors) {
    await assert.rejects(() => lookupProviderIdentity(async () => Promise.reject(error)), (e) => e === error)
  }
})
