import type { ProviderIdentity, ProviderLookup } from '@/libs/provider-identity'
import type { ConsoleRole } from '@/libs/role'

/**
 * 主控台入口與側欄的決定：進哪一頁、側欄顯示哪些群組。純函式，不含 React。
 * 身分與供應商判斷都只影響導覽，不是權限控管。
 */

export const USER_HOME = '/dashboard'
export const PROVIDER_HOME = '/provider-dashboard'
export const PROVIDER_REGISTER = '/provider-dashboard/settings'

export type ConsoleHome =
  /** 顯示選身分頁 */
  | { kind: 'choose' }
  /** 還在判斷（等錢包或等 Gateway），先顯示載入狀態，不先導到可能錯的頁面 */
  | { kind: 'pending' }
  | { kind: 'go'; href: string }

/**
 * 已選過身分且錢包已連線時，主控台的首頁：
 * 使用者 → 總覽；供應商 → 已註冊就到收益總覽，否則到註冊與質押。
 * 供應商判斷失敗（unknown）時不猜，退回選身分頁，由使用者自己進入。
 */
export function resolveConsoleHome(args: { role: ConsoleRole | null; connected: boolean; provider: ProviderLookup }): ConsoleHome {
  const { role, connected, provider } = args
  if (!role || !connected) return { kind: 'choose' }
  if (role === 'user') return { kind: 'go', href: USER_HOME }
  if (provider === 'loading') return { kind: 'pending' }
  if (provider === 'unknown') return { kind: 'choose' }
  return { kind: 'go', href: provider === 'provider' ? PROVIDER_HOME : PROVIDER_REGISTER }
}

/** 選身分頁的「進入主控台」按鈕：判斷不出來時退回身分的預設首頁 */
export function startHref(role: ConsoleRole, provider: ProviderLookup): string {
  if (role === 'user') return USER_HOME
  return provider === 'none' ? PROVIDER_REGISTER : PROVIDER_HOME
}

/**
 * 側欄要顯示的群組。約定：供應商群組是 groups 的最後一組。
 * 是供應商（任何狀態）→ 完整群組；不是 → 只留一個「成為供應商」項目；還不知道或查詢失敗 → 不顯示（避免閃動）。
 * 入口選了供應商身分時，供應商群組排在最前面（只是排序偏好）。
 */
export function visibleNavGroups<I, G extends { group: string; items: I[] }>(
  groups: readonly G[],
  becomeProviderItem: I,
  lookup: ProviderLookup,
  role: ConsoleRole | null
): G[] {
  const providerGroup = groups[groups.length - 1]
  const rest = groups.slice(0, -1)
  if (!providerGroup) return [...groups]
  const identity: ProviderIdentity | null = lookup === 'provider' || lookup === 'none' ? lookup : null
  if (identity === null) return rest
  const shown: G = identity === 'provider' ? providerGroup : { ...providerGroup, items: [becomeProviderItem] }
  return role === 'provider' ? [shown, ...rest] : [...rest, shown]
}
