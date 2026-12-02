/**
 * 本機沒有紀錄時（關掉分頁後紀錄被清掉、換了瀏覽器或裝置），從 Gateway 找出這個帳戶「還在進行中」的入金與代送，
 * 讓入金頁自動接續顯示進度，也讓使用者不會因為看不到進度而再簽一次（MANUAL_TEST_CHECKLIST 2.5）。
 *
 * 只看最近 24 小時內建立的：太久以前、一直沒有完成的（例如卡在 Circle 證明）不會每次進頁面都被帶出來，
 * 仍可在入金紀錄與「鏈上活動」查到。清單由 Gateway 依建立時間由新到舊排序；這裡取最新的一筆。
 */
import type { RelayRequest } from './api/funds'
import type { CrossChainDeposit, CrossChainPhase } from './api/types'
import { isTerminalPhase } from './crosschain'
import { RELAY_FAILED_STATUSES, sameAddress } from './relay'

export const RESUME_WINDOW_SECONDS = 24 * 3600

const recent = (createdAt: number | null, nowSeconds: number, windowSeconds: number): boolean =>
  createdAt !== null && createdAt <= nowSeconds + 300 && nowSeconds - createdAt <= windowSeconds

/**
 * 使用者還在等的入金階段。CREDITED（Solver 已墊付且帳本已反映）與 COMPLETED 對使用者而言已經完成：
 * 錢已在帳戶裡，剩下的只是 Solver 取回墊款，不自動帶出，以免使用者以為還有一筆沒完成。
 */
const USER_WAITING_PHASES: readonly CrossChainPhase[] = ['SOURCE_PENDING', 'SOURCE_CONFIRMED', 'CREDITED_ON_CHAIN', 'REORGED', 'UNKNOWN']

/** 入金紀錄中最新一筆、24 小時內建立、使用者還在等的跨鏈入金；沒有則為 null。 */
export function pickResumableDeposit(
  deposits: readonly CrossChainDeposit[],
  nowSeconds: number,
  windowSeconds: number = RESUME_WINDOW_SECONDS
): CrossChainDeposit | null {
  let best: CrossChainDeposit | null = null
  for (const d of deposits) {
    if (isTerminalPhase(d.phase) || !USER_WAITING_PHASES.includes(d.phase) || !recent(d.createdAt, nowSeconds, windowSeconds)) continue
    if (!best || (d.createdAt as number) > (best.createdAt as number)) best = d
  }
  return best
}

/**
 * 跨鏈入金頁要不要自動帶出一筆（每個帳戶／部署只決定一次）。
 * 已經在追蹤、本機有紀錄、正在送出或清單還沒載入時先不決定（done=false，之後再試）；
 * 決定之後（done=true）不論有沒有帶出，都不再改動使用者自己的選擇。
 */
export function decideAutoPick(args: {
  alreadyDecided: boolean
  tracking: boolean
  hasStoredPending: boolean
  busy: boolean
  deposits: readonly CrossChainDeposit[] | null
  nowSeconds: number
}): { done: boolean; depositId: string | null } {
  if (args.alreadyDecided || args.tracking || args.hasStoredPending || args.busy || args.deposits === null) return { done: false, depositId: null }
  return { done: true, depositId: pickResumableDeposit(args.deposits, args.nowSeconds)?.id ?? null }
}

/**
 * 代送請求是否還在進行中（從使用者的角度：還沒有一個確定的結果）。
 * - QUEUED、SENT：還沒上鏈。
 * - BURN 已 CONFIRMED 但還沒 finalized，或還沒對應到跨鏈入金：被重組時 Gateway 會重送，入金頁要繼續追蹤。
 * - DEPOSIT 已 CONFIRMED：資金已在鏈上進入 Vault，入帳由帳戶總覽顯示，不再接續（Indexer 落後時不會每次進頁面都重新等待）。
 * - FAILED、EXPIRED、CANCELLED，以及不認得的狀態：不算進行中（不認得的狀態不自動接續，避免誤導）。
 */
export function isActiveRelay(r: RelayRequest): boolean {
  if (RELAY_FAILED_STATUSES.includes(r.status)) return false
  if (r.status === 'QUEUED' || r.status === 'SENT') return true
  if (r.status !== 'CONFIRMED') return false
  if (r.kind === 'BURN') return !r.finalized || !r.burn?.crossChainDepositId
  return false
}

/**
 * 表單要接續哪一筆代送：本機紀錄優先，沒有時用 Gateway 上找到的。
 * 不是以已連接的錢包操作（唯讀檢視他人地址）、表單正在處理，或這個表單已經送出／接續過的，都不接續。
 */
export function relayToResume(args: {
  canResume: boolean
  busy: boolean
  storedId: string | null
  activeRelayId: string | null
  handled: ReadonlySet<string>
}): string | null {
  if (!args.canResume || args.busy) return null
  const id = args.storedId ?? args.activeRelayId
  return id && !args.handled.has(id) ? id : null
}

/**
 * 防重複簽名的提醒：Gateway 上有這個帳戶還沒上鏈（QUEUED／SENT）的代送時，再送一筆要先確認。
 * 這個表單自己送出或接續過的不算（Gateway 的清單最多 60 秒才更新，自己剛完成的請求可能還顯示 SENT）。
 */
export function duplicateGuard(args: {
  canResume: boolean
  activeRelay: RelayRequest | null
  handled: ReadonlySet<string>
  confirmedId: string | null
}): { relay: RelayRequest | null; needsConfirm: boolean } {
  const r = args.activeRelay
  if (!args.canResume || !r || args.handled.has(r.id) || (r.status !== 'QUEUED' && r.status !== 'SENT')) return { relay: null, needsConfirm: false }
  return { relay: r, needsConfirm: args.confirmedId !== r.id }
}

/** 這個帳戶自己付款（account＝付款人）、指定種類、24 小時內、仍在進行中的最新一筆代送；沒有則為 null。 */
export function pickActiveRelay(
  requests: readonly RelayRequest[],
  kind: 'DEPOSIT' | 'BURN',
  account: string,
  nowSeconds: number,
  windowSeconds: number = RESUME_WINDOW_SECONDS
): RelayRequest | null {
  let best: RelayRequest | null = null
  for (const r of requests) {
    if (r.kind !== kind || !sameAddress(r.account, account)) continue
    if (!isActiveRelay(r) || !recent(r.createdAt, nowSeconds, windowSeconds)) continue
    if (!best || (r.createdAt as number) > (best.createdAt as number)) best = r
  }
  return best
}
