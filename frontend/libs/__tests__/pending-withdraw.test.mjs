// 未送出的出金憑證（F-6）：本機鍵含身分與 withdrawalId，同一帳戶可同時保存多張。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearPendingProof, pendingProofKey, readPendingProofs, writePendingProof } from '../pending-withdraw.ts'

const ACCOUNT = '0x1111111111111111111111111111111111111111'
const VAULT = '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5'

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

const proof = (over = {}) => ({
  withdrawalId: 'w-user-1',
  account: ACCOUNT,
  role: 'user',
  amount: '2500000',
  token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  nonce: 3,
  deadline: 1_790_003_600,
  signature: '0x' + 'ab'.repeat(65),
  vault: VAULT,
  chainId: 84532,
  method: 'userWithdraw',
  replay: false,
  relay: null,
  ...over,
})

test('先存使用者 proof 再存供應商 proof，兩張都在（舊版會覆蓋第一張）', () => {
  const storage = memoryStorage()
  const user = proof()
  const provider = proof({ withdrawalId: 'w-prov-1', role: 'provider', method: 'providerWithdraw', nonce: 4, deadline: 1_790_001_000 })
  writePendingProof(user, storage)
  writePendingProof(provider, storage)
  const all = readPendingProofs(84532, VAULT.toLowerCase(), ACCOUNT.toUpperCase().replace('0X', '0x'), storage)
  assert.equal(all.length, 2)
  // 依期限由近到遠
  assert.deepEqual(all.map((p) => p.withdrawalId), ['w-prov-1', 'w-user-1'])
  assert.notEqual(pendingProofKey(user), pendingProofKey(provider))
  // 同一身分的第二張也不會覆蓋第一張
  writePendingProof(proof({ withdrawalId: 'w-user-2', nonce: 5 }), storage)
  assert.equal(readPendingProofs(84532, VAULT, ACCOUNT, storage).length, 3)
})

test('清除只移除那一張；別的部署或帳戶的不會被讀到', () => {
  const storage = memoryStorage()
  writePendingProof(proof(), storage)
  writePendingProof(proof({ withdrawalId: 'w-prov-1', role: 'provider' }), storage)
  writePendingProof(proof({ withdrawalId: 'w-other', chainId: 31337 }), storage)
  clearPendingProof(proof(), storage)
  assert.deepEqual(readPendingProofs(84532, VAULT, ACCOUNT, storage).map((p) => p.withdrawalId), ['w-prov-1'])
  assert.deepEqual(readPendingProofs(84532, VAULT, '0x2222222222222222222222222222222222222222', storage), [])
})

test('舊版的鍵（只含鏈、Vault、帳戶）仍讀得到，送出後一併移除', () => {
  const storage = memoryStorage()
  const legacyKey = `settle402:withdraw-proof:84532:${VAULT.toLowerCase()}:${ACCOUNT.toLowerCase()}`
  storage.setItem(legacyKey, JSON.stringify(proof({ withdrawalId: 'w-legacy' })))
  writePendingProof(proof(), storage)
  assert.deepEqual(readPendingProofs(84532, VAULT, ACCOUNT, storage).map((p) => p.withdrawalId).sort(), ['w-legacy', 'w-user-1'])
  clearPendingProof(proof({ withdrawalId: 'w-legacy' }), storage)
  assert.equal(storage.getItem(legacyKey), null)
  assert.deepEqual(readPendingProofs(84532, VAULT, ACCOUNT, storage).map((p) => p.withdrawalId), ['w-user-1'])
  // 格式不符的內容略過
  storage.setItem(`${legacyKey}:user:bad`, '{"nope":1}')
  assert.equal(readPendingProofs(84532, VAULT, ACCOUNT, storage).length, 1)
  // 沒有可用的儲存空間時不拋出
  assert.deepEqual(readPendingProofs(84532, VAULT, ACCOUNT, null), [])
})
