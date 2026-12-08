import { isTerminalStatus, type ApprovalView } from '@/libs/agent-approvals'

/**
 * 支付憑證頁與代理服務（Claude 的付款請求）的對應。純函式，不含 React。
 * 對應只靠請求的 `macaroonId`（Gateway 配發的憑證 UUID）；請求上的 `previousMacaroonIds` 是被取消的舊憑證，不算。
 */

const lower = (value: string): string => value.toLowerCase()

/**
 * 這張 Gateway 憑證是由哪一個付款請求產生的；沒有（不是 Claude 代理付的）回 null。
 * exact 付款沒有憑證，不會對應到任何憑證。同一張憑證有多個請求時取最新的。
 */
export function requestForCredential(views: readonly ApprovalView[], macaroonId: string): ApprovalView | null {
  const id = lower(macaroonId)
  let best: ApprovalView | null = null
  for (const view of views) {
    if (view.kind !== 'settle402' || view.macaroonId === null || lower(view.macaroonId) !== id) continue
    if (best === null || view.createdAtMs > best.createdAtMs) best = view
  }
  return best
}

/**
 * 這個請求算不算「沒有 Gateway 憑證的已結束請求」：已結束，而且是 exact（錢包直接付款，沒有憑證），
 * 或是沒有綁定憑證的 settle402（被拒絕、過期，或在簽發憑證前就失敗）。有憑證的 settle402 看憑證表與憑證明細。
 */
export function isCredentiallessFinished(view: ApprovalView): boolean {
  if (!isTerminalStatus(view.status)) return false
  return view.kind === 'exact' || (view.kind === 'settle402' && view.macaroonId === null)
}

/** 「其他付款請求」的一列（exact，或沒有憑證的 settle402） */
export interface OtherRequestRow {
  id: string
  kind: ApprovalView['kind']
  status: ApprovalView['status']
  /** exact 的收款地址；settle402 的供應商地址；都沒有時是 null */
  payee: string | null
  /**
   * USDC 最小單位的十進位字串；沒有任何來源時是 null（顯示為未知，不顯示 0）。
   * exact 是實際或授權的付款金額；settle402 沒有簽出憑證，這是請求的單次價格（不是已付金額）。
   */
  amount: string | null
  /** 交易雜湊（只有 exact）；沒有送出或結果沒帶時是 null */
  transaction: string | null
  atMs: number
}

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/
const AMOUNT_RE = /^\d{1,78}$/

function firstAmount(...candidates: (string | null | undefined)[]): string | null {
  for (const value of candidates) if (typeof value === 'string' && AMOUNT_RE.test(value)) return value
  return null
}

/**
 * 已結束、沒有 Gateway 憑證的請求，新的在前。exact 的金額優先用實際結果，其次是簽名的授權，最後是請求的單次價格；
 * settle402 沒有付款結果，只列單次價格。
 */
export function otherRequests(views: readonly ApprovalView[]): OtherRequestRow[] {
  return views
    .filter(isCredentiallessFinished)
    .map((view): OtherRequestRow => {
      const exact = view.kind === 'exact'
      const tx = exact ? (view.result?.transaction ?? null) : null
      return {
        id: view.id,
        kind: view.kind,
        status: view.status,
        payee: exact ? (view.result?.payTo ?? view.exact?.payTo ?? view.payTo) : (view.provider ?? view.payTo),
        amount: exact ? firstAmount(view.result?.amount, view.exact?.amount, view.pricePerCall) : firstAmount(view.pricePerCall),
        transaction: tx !== null && TX_HASH_RE.test(tx) ? tx : null,
        atMs: view.completedAtMs ?? view.createdAtMs,
      }
    })
    .sort((a, b) => b.atMs - a.atMs)
}
