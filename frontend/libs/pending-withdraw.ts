/**
 * 已取得但尚未送出的出金憑證（WithdrawProof）。
 *
 * Gateway 簽出 proof 時已把金額移到「出金處理中」；使用者若在送出交易前離開頁面，
 * 這張 proof 在期限內仍可由帳戶自行送出（逾期後 Gateway 會在鏈上確認未使用才回收）。
 * 這裡只是本機瀏覽器的便利紀錄（localStorage），不是權威資料：清除後仍可在期限後由 Gateway 回收。
 *
 * 鍵含鏈、Vault、帳戶、身分（user／provider）與 withdrawalId，同一帳戶可以同時保存多張（F-6）：
 * 先以使用者身分取得 proof 沒送出、再以供應商身分申請時，第一張不會被覆蓋。
 * 舊版的鍵（只含鏈、Vault、帳戶）仍會讀出，送出或清除時一併移除。
 */
import type { WithdrawProof } from './api/funds'

const PREFIX = 'settle402:withdraw-proof'

export interface KeyValueStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function browserStorage(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function accountKey(chainId: number, vault: string, account: string): string {
  return `${PREFIX}:${chainId}:${vault.toLowerCase()}:${account.toLowerCase()}`
}

export function pendingProofKey(proof: Pick<WithdrawProof, 'chainId' | 'vault' | 'account' | 'role' | 'withdrawalId'>): string {
  return `${accountKey(proof.chainId, proof.vault, proof.account)}:${proof.role}:${encodeURIComponent(proof.withdrawalId)}`
}

function parse(raw: string | null): WithdrawProof | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as WithdrawProof
    if (typeof value?.signature !== 'string' || typeof value?.deadline !== 'number') return null
    if (typeof value.withdrawalId !== 'string' || (value.role !== 'user' && value.role !== 'provider')) return null
    return value
  } catch {
    return null
  }
}

/** 這個帳戶在這個部署的全部未送出憑證，依期限由近到遠排序（不過濾已過期者，由呼叫端決定）。 */
export function readPendingProofs(chainId: number, vault: string, account: string, storage: KeyValueStorage | null = browserStorage()): WithdrawProof[] {
  if (!storage) return []
  const base = accountKey(chainId, vault, account)
  const found = new Map<string, WithdrawProof>()
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key === null || (key !== base && !key.startsWith(`${base}:`))) continue
      const proof = parse(storage.getItem(key))
      // 舊鍵與新鍵可能存著同一張：以 withdrawalId＋身分去重
      if (proof) found.set(`${proof.role}:${proof.withdrawalId}`, proof)
    }
  } catch {
    return []
  }
  return Array.from(found.values()).sort((a, b) => a.deadline - b.deadline)
}

export function writePendingProof(proof: WithdrawProof, storage: KeyValueStorage | null = browserStorage()): void {
  try {
    storage?.setItem(pendingProofKey(proof), JSON.stringify(proof))
  } catch {
    // 無法儲存只是失去「繼續送出」的捷徑
  }
}

/** 移除這張憑證（含舊版鍵中存的同一張）。 */
export function clearPendingProof(
  proof: Pick<WithdrawProof, 'chainId' | 'vault' | 'account' | 'role' | 'withdrawalId'>,
  storage: KeyValueStorage | null = browserStorage()
): void {
  if (!storage) return
  try {
    storage.removeItem(pendingProofKey(proof))
    const legacyKey = accountKey(proof.chainId, proof.vault, proof.account)
    const legacy = parse(storage.getItem(legacyKey))
    if (legacy && legacy.withdrawalId === proof.withdrawalId && legacy.role === proof.role) storage.removeItem(legacyKey)
  } catch {
    // 同上
  }
}
