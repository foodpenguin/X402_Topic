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

export function writeRole(role: ConsoleRole): void {
  try {
    window.localStorage.setItem(ROLE_KEY, role)
  } catch {
    // 無法儲存只是下次不記得
  }
}

export const roleHome: Record<ConsoleRole, string> = {
  user: '/dashboard',
  provider: '/provider-dashboard',
}
