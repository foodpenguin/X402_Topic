/**
 * 側欄「待簽付款」旁的件數：進行中的請求有幾件。
 * 資料只來自兩處既有的請求：待簽付款頁每 15 秒的更新，以及其他頁面在登入後偶爾補取的一次（見 useApprovalCount）；
 * 這裡不輪詢。只放在記憶體，不寫入任何儲存空間；以擁有者地址區分，換帳戶後不會看到上一個帳戶的件數。
 */

/** 一次取的請求數（伺服器上限 100）：側欄徽章與待簽清單的第一頁都用它 */
export const OPEN_PAGE_SIZE = 100

/** 進行中的件數。atLeast：還有更多沒取回，count 只是下限（徽章顯示 100+） */
export interface OpenCount {
  count: number
  atLeast: boolean
}

/** 已取回 loaded 件；伺服器還有下一頁（nextCursor 不是 null）時，件數只是「至少這麼多」 */
export function openCountOf(loaded: number, hasMore: boolean): OpenCount {
  return { count: loaded, atLeast: hasMore }
}

export interface OpenCountEntry extends OpenCount {
  owner: string
  atMs: number
}

type Listener = () => void

export class OpenCountStore {
  private entry: OpenCountEntry | null = null
  private listeners = new Set<Listener>()

  get = (): OpenCountEntry | null => this.entry

  set(owner: string, open: OpenCount, atMs: number): void {
    this.entry = { owner: owner.toLowerCase(), count: open.count, atLeast: open.atLeast, atMs }
    this.emit()
  }

  clear(): void {
    if (this.entry === null) return
    this.entry = null
    this.emit()
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    this.listeners.forEach((listener) => listener())
  }
}

export const approvalCountStore = new OpenCountStore()

/** 件數太久沒更新就在換頁時補取一次（只在換頁時，不是計時器） */
export const COUNT_STALE_MS = 60_000

/** 要顯示的件數；沒有登入、擁有者不同、還沒取得時是 null（不顯示徽章）。0 件也回傳（count 為 0），由畫面決定不顯示。 */
export function visibleOpenCount(entry: OpenCountEntry | null, signedInOwner: string | null): OpenCount | null {
  if (!entry || !signedInOwner) return null
  return entry.owner === signedInOwner.toLowerCase() ? { count: entry.count, atLeast: entry.atLeast } : null
}

/** 這個擁有者的件數是不是需要補取（沒有、屬於別人、或已經超過 COUNT_STALE_MS） */
export function openCountNeedsRefresh(entry: OpenCountEntry | null, owner: string, nowMs: number): boolean {
  if (!entry || entry.owner !== owner.toLowerCase()) return true
  return nowMs - entry.atMs >= COUNT_STALE_MS || nowMs < entry.atMs
}

/** 徽章文字：件數是完整的就顯示數字；只是下限（還有更多）時加 +，例如 100+ */
export function countBadgeText(open: OpenCount): string {
  return open.atLeast ? `${open.count}+` : String(open.count)
}
