/**
 * 進行中入金的本機紀錄（跨鏈燒毀的交易雜湊、免 gas 代送的請求編號）。
 *
 * 原本存在 sessionStorage：重新整理後還在，但關掉分頁就被瀏覽器清掉，回來時不會接續進度；
 * 免 gas 代送還沒上鏈時，使用者容易以為沒送出而再簽一次（兩份授權都會生效）。2026-12-02 的真人測試
 * （MANUAL_TEST_CHECKLIST 2.5）因此沒有通過。改存 localStorage：關掉分頁、甚至關掉瀏覽器都還在。
 *
 * - 只存交易雜湊與請求編號（鏈上與 Gateway 的公開資訊），沒有任何秘密；鍵含鏈、Vault 與地址，不同帳戶互不影響。
 * - 每筆附 savedAt，超過 7 天視為過期並移除：放棄的紀錄不會永遠留著。
 * - 這只是本機的便利紀錄，不是權威資料：清掉或過期後，入金頁仍會向 Gateway 查詢進行中的入金與代送（libs/resume.ts）。
 * - 舊版存在 sessionStorage 的紀錄讀到時搬過來，更新當下正在進行的入金不會中斷。
 */
import type { KeyValueStorage } from './pending-withdraw'

export const PENDING_TTL_MS = 7 * 24 * 3600 * 1000

type Envelope = { v: 1; savedAt: number; value: unknown }

function localStore(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function sessionStore(): KeyValueStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

export interface StoreOptions<T> {
  /** 檢查內容；不合格時回傳 null（該筆會被移除） */
  validate: (value: unknown) => T | null
  /** 舊版 sessionStorage 的原始字串轉成內容；沒有舊格式時省略 */
  legacy?: (raw: string) => T | null
  storage?: KeyValueStorage | null
  legacyStorage?: KeyValueStorage | null
  now?: () => number
}

export function readStored<T>(key: string, opts: StoreOptions<T>): T | null {
  const storage = opts.storage === undefined ? localStore() : opts.storage
  const legacyStorage = opts.legacyStorage === undefined ? sessionStore() : opts.legacyStorage
  const now = (opts.now ?? Date.now)()
  try {
    const raw = storage?.getItem(key) ?? null
    if (raw !== null) {
      const env = JSON.parse(raw) as Partial<Envelope>
      const value = env && env.v === 1 && typeof env.savedAt === 'number' ? opts.validate(env.value) : null
      if (value === null || now - (env.savedAt as number) > PENDING_TTL_MS || (env.savedAt as number) > now + 60_000) {
        storage?.removeItem(key)
        return null
      }
      return value
    }
  } catch {
    try {
      storage?.removeItem(key)
    } catch {
      // 儲存空間不可用
    }
    return null
  }
  // 舊版：sessionStorage 裡的紀錄搬到 localStorage（以搬移當下的時間起算期限）
  if (!opts.legacy || !legacyStorage) return null
  try {
    const raw = legacyStorage.getItem(key)
    if (raw === null) return null
    legacyStorage.removeItem(key)
    const value = opts.legacy(raw)
    if (value === null) return null
    writeStored(key, value, { storage, now: opts.now })
    return value
  } catch {
    return null
  }
}

export function writeStored(key: string, value: unknown, opts: { storage?: KeyValueStorage | null; now?: () => number } = {}): void {
  const storage = opts.storage === undefined ? localStore() : opts.storage
  try {
    const env: Envelope = { v: 1, savedAt: (opts.now ?? Date.now)(), value }
    storage?.setItem(key, JSON.stringify(env))
  } catch {
    // 無法儲存只是失去「關掉分頁後自動接續」；入金頁仍會向 Gateway 查詢進行中的入金
  }
}

/** 移除紀錄（含舊版 sessionStorage 裡的同一個鍵） */
export function clearStored(key: string, opts: { storage?: KeyValueStorage | null; legacyStorage?: KeyValueStorage | null } = {}): void {
  const storage = opts.storage === undefined ? localStore() : opts.storage
  const legacyStorage = opts.legacyStorage === undefined ? sessionStore() : opts.legacyStorage
  try {
    storage?.removeItem(key)
  } catch {
    // 同上
  }
  try {
    legacyStorage?.removeItem(key)
  } catch {
    // 同上
  }
}
