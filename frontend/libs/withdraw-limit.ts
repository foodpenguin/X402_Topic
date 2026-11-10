/**
 * 出金上限（FE-FIX-06）。純函式，可直接以 node 測試。
 *
 * Gateway 簽出出金憑證前檢查兩個上限（Backend/src/api/services/withdrawService.js）：
 *   1. 帳本：可用 − 爭議保留（ledger.spendable）；不足回 INSUFFICIENT_BALANCE
 *   2. 鏈上：Vault.getAvailableBalance − （圈存 ＋ 已消費未上鏈 ＋ 出金處理中）；不足回 EXCEEDS_ONCHAIN_BALANCE
 * 原本畫面只檢查第 1 項，第 2 項要送出後才知道。第 2 項比第 1 項小，代表鏈上已結算的錢比帳本少：
 * 通常是收入或入金尚未上鏈或尚未同步，等下一批結算（每小時）後就能出金。
 *
 * 供應商的待上鏈收益記在另一個欄位（earnedUnposted），上鏈後才計入可用，所以不在任何一個上限裡；畫面另外提示。
 */

export interface WithdrawLimitInput {
  /** 帳本可用（availableBalance）；讀不到為 null */
  available: bigint | null
  disputeReserved: bigint | null
  locked: bigint | null
  spentUnposted: bigint | null
  withdrawPending: bigint | null
  /** Vault.getAvailableBalance(account)；讀不到為 null */
  onChainAvailable: bigint | null
}

export interface WithdrawLimit {
  /** 實際可出金的上限；帳本讀不到時為 null */
  max: bigint | null
  ledgerMax: bigint | null
  /** 鏈上的上限；鏈上餘額或帳本的保留欄位讀不到時為 null（不臆測） */
  chainMax: bigint | null
  /** 上限由鏈上決定（鏈上已結算的錢比帳本少） */
  limitedByChain: boolean
  /** 帳本有、但鏈上還不能動用的金額 */
  gap: bigint
}

const ZERO = BigInt(0)
const floor0 = (x: bigint) => (x > ZERO ? x : ZERO)

export function withdrawLimit(input: WithdrawLimitInput): WithdrawLimit {
  const ledgerMax = input.available === null ? null : floor0(input.available - (input.disputeReserved ?? ZERO))
  const committedKnown = input.locked !== null && input.spentUnposted !== null && input.withdrawPending !== null
  const chainMax =
    input.onChainAvailable === null || !committedKnown
      ? null
      : floor0(input.onChainAvailable - ((input.locked as bigint) + (input.spentUnposted as bigint) + (input.withdrawPending as bigint)))
  if (ledgerMax === null) return { max: null, ledgerMax, chainMax, limitedByChain: false, gap: ZERO }
  if (chainMax === null || chainMax >= ledgerMax) return { max: ledgerMax, ledgerMax, chainMax, limitedByChain: false, gap: ZERO }
  return { max: chainMax, ledgerMax, chainMax, limitedByChain: true, gap: ledgerMax - chainMax }
}
