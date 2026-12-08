/**
 * 主控台入口選的身分（只是個人偏好，存在 localStorage）：決定主控台先顯示哪一組選單與進入哪一頁。
 * 不是權限控管——資料權限由錢包簽名決定。
 */
export type ConsoleRole = 'user' | 'provider'

const ROLE_KEY = 'settle402:role'

export function readRole(): ConsoleRole | null {
  try {
    const value = window.localStorage.getItem(ROLE_KEY)
    return value === 'user' || value === 'provider' ? value : null
  } catch {
    return null
  }
}

const listeners = new Set<() => void>()

export function writeRole(role: ConsoleRole): void {
  try {
    window.localStorage.setItem(ROLE_KEY, role)
  } catch {
    // 無法儲存只是下次不記得
  }
  // 同一個分頁裡的其他元件（頁首的「主控台」連結）立刻跟著更新；其他分頁由 storage 事件通知
  listeners.forEach((listener) => listener())
}

/** 訂閱身分偏好的變更（本分頁的 writeRole 與其他分頁的修改），回傳取消訂閱的函式 */
export function subscribeRole(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ROLE_KEY) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}
