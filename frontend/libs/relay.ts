/**
 * Gateway 代送請求（規格 v3 §13：Gasless 入金、代送出金）的共用輪詢，以及各流程共用的小工具（F-9）。
 * 純函式（查詢、等待與時鐘都由呼叫端注入），可直接以 node 測試。
 *
 * 代送請求的終態：CONFIRMED（交易已上鏈且成功）、FAILED／EXPIRED／CANCELLED（沒有完成，資金沒有變動）。
 * 輪詢期間的網路錯誤只代表「這次沒查到」，不是失敗；逾時也不是失敗：交易可能仍在途或已上鏈，
 * 呼叫端必須另外在鏈上確認（例如出金的 isNonceUsed）後才能提供「自行送出」。
 */
import type { RelayRequest } from './api/funds'

type Hash = `0x${string}`

export const sameAddress = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const RELAY_FAILED_STATUSES: readonly string[] = ['FAILED', 'EXPIRED', 'CANCELLED']
export const RELAY_POLL_MS = 4_000
export const RELAY_TIMEOUT_MS = 10 * 60_000
/** 已確認、等待 finality 的代送最多追蹤多久（來源鏈 Ethereum 約 15 分鐘達到 finality） */
export const RELAY_FINALITY_TIMEOUT_MS = 45 * 60_000

export type RelayOutcome =
  | { kind: 'confirmed'; request: RelayRequest }
  | { kind: 'failed'; request: RelayRequest }
  /** 等待逾時：最後一次查到的狀態（可能為 null），結果未知 */
  | { kind: 'timeout'; request: RelayRequest | null }

export async function pollRelay(args: {
  fetch: () => Promise<RelayRequest>
  /** 已知的請求（例如送件時的回應）；逾時且從未查到時回傳它 */
  initial?: RelayRequest | null
  onUpdate?: (request: RelayRequest) => void
  /** 視為完成的條件；預設 status 為 CONFIRMED */
  isDone?: (request: RelayRequest) => boolean
  timeoutMs?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** 中止後不再查詢，回傳 timeout（呼叫端以 signal.aborted 區分） */
  signal?: AbortSignal
}): Promise<RelayOutcome> {
  const now = args.now ?? Date.now
  const wait = args.sleep ?? sleep
  const isDone = args.isDone ?? ((r: RelayRequest) => r.status === 'CONFIRMED')
  const deadline = now() + (args.timeoutMs ?? RELAY_TIMEOUT_MS)
  let latest: RelayRequest | null = args.initial ?? null
  while (now() < deadline && !args.signal?.aborted) {
    let fresh: RelayRequest | null = null
    try {
      fresh = await args.fetch()
    } catch {
      // Gateway 暫時無法連線：這次沒查到，繼續等到逾時
    }
    if (fresh) {
      latest = fresh
      args.onUpdate?.(fresh)
      if (isDone(fresh)) return { kind: 'confirmed', request: fresh }
      if (RELAY_FAILED_STATUSES.includes(fresh.status)) return { kind: 'failed', request: fresh }
    }
    await wait(args.intervalMs ?? RELAY_POLL_MS)
  }
  return { kind: 'timeout', request: latest }
}

export type FinalityOutcome =
  | { kind: 'finalized'; txHash: string }
  /** 被重組掉後沒有重送成功（授權逾期或被取消）：資金沒有變動 */
  | { kind: 'failed'; request: RelayRequest }
  /** 逾時或被中止：結果未知 */
  | { kind: 'timeout' }

/**
 * 代送回報 CONFIRMED（1 個確認）之後繼續追蹤到 finalized（規格 v3 §13.4）。在那之前交易若被重組掉而授權仍未使用，
 * Gateway 會退回 QUEUED、以同一份授權重送，交易雜湊會改變：每換一次就呼叫 onReplaced，讓呼叫端改追蹤新的交易。
 */
export async function watchRelayFinality(args: {
  fetch: () => Promise<RelayRequest>
  /** 已交給呼叫端追蹤的交易雜湊 */
  txHash: string
  onReplaced: (txHash: string) => Promise<unknown> | void
  onUpdate?: (request: RelayRequest) => void
  timeoutMs?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  signal?: AbortSignal
}): Promise<FinalityOutcome> {
  const now = args.now ?? Date.now
  const deadline = now() + (args.timeoutMs ?? RELAY_FINALITY_TIMEOUT_MS)
  let current = args.txHash
  for (;;) {
    const outcome = await pollRelay({
      fetch: args.fetch,
      onUpdate: args.onUpdate,
      isDone: (r) => r.status === 'CONFIRMED' && r.txHash !== null && (r.finalized || !sameAddress(r.txHash, current)),
      timeoutMs: Math.max(0, deadline - now()),
      intervalMs: args.intervalMs,
      sleep: args.sleep,
      now,
      signal: args.signal,
    })
    if (outcome.kind === 'failed') return outcome
    if (outcome.kind === 'timeout') return { kind: 'timeout' }
    const r = outcome.request
    if (r.txHash && !sameAddress(r.txHash, current)) {
      current = r.txHash
      await args.onReplaced(current)
    }
    if (r.finalized) return { kind: 'finalized', txHash: current }
  }
}

export interface ReceiptReader {
  getTransactionReceipt: (args: { hash: Hash }) => Promise<{ status: 'success' | 'reverted'; blockNumber: bigint }>
}

/**
 * 代送回報 CONFIRMED 後，以瀏覽器自己的 RPC 取得收據（F-5）。公開節點可能還沒看到這筆交易，
 * 查不到時等待後重試；全部查不到回傳 null（代表「已確認，等待節點同步」，不是失敗）。
 */
export async function waitForRelayedReceipt(
  reader: ReceiptReader,
  hash: string,
  options: { attempts?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<{ status: 'success' | 'reverted'; blockNumber: bigint } | null> {
  const attempts = Math.max(1, options.attempts ?? 10)
  const wait = options.sleep ?? sleep
  for (let i = 0; i < attempts; i++) {
    try {
      const receipt = await reader.getTransactionReceipt({ hash: hash as Hash })
      if (receipt) return { status: receipt.status, blockNumber: receipt.blockNumber }
    } catch {
      // 收據還沒出現（TransactionReceiptNotFoundError）或 RPC 暫時失敗：稍後再查
    }
    if (i < attempts - 1) await wait(options.intervalMs ?? 3_000)
  }
  return null
}
