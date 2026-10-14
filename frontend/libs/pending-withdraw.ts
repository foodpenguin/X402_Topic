/**
 * 已取得但尚未送出的出金憑證（WithdrawProof）。
 *
 * Gateway 簽出 proof 時已把金額移到「出金處理中」；使用者若在送出交易前離開頁面，
 * 這張 proof 在期限內仍可由帳戶自行送出（逾期後 Gateway 會在鏈上確認未使用才回收）。
 * 這裡只是本機瀏覽器的便利紀錄（localStorage），不是權威資料：清除後仍可在期限後由 Gateway 回收。
 */
import type { WithdrawProof } from './api/funds'

const PREFIX = 'settle402:withdraw-proof'

function key(chainId: number, vault: string, account: string): string {
  return `${PREFIX}:${chainId}:${vault.toLowerCase()}:${account.toLowerCase()}`
}

export function readPendingProof(chainId: number, vault: string, account: string): WithdrawProof | null {
  try {
    const raw = window.localStorage.getItem(key(chainId, vault, account))
    if (!raw) return null
    const value = JSON.parse(raw) as WithdrawProof
    if (typeof value?.signature !== 'string' || typeof value?.deadline !== 'number') return null
    return value
  } catch {
    return null
  }
}

export function writePendingProof(proof: WithdrawProof): void {
  try {
    window.localStorage.setItem(key(proof.chainId, proof.vault, proof.account), JSON.stringify(proof))
  } catch {
    // 無法儲存只是失去「繼續送出」的捷徑
  }
}

export function clearPendingProof(chainId: number, vault: string, account: string): void {
  try {
    window.localStorage.removeItem(key(chainId, vault, account))
  } catch {
    // 同上
  }
}
