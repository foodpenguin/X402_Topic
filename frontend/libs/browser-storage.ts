/** 瀏覽器 localStorage 的最小介面；不能用（隱私模式、被封鎖）時 browserStorage() 回傳 null */
export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

export function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}
