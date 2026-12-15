/**
 * 政策的「允許的供應商」：把白名單、Gateway 的供應商目錄與已選的地址合成一份可選清單。純函式。
 *
 * 每一項都帶著核對用的資訊：名稱（商家資料或端點主機名）、端點主機名、白名單暱稱、質押、是否在目錄內。
 * 商家資料與端點是供應商自己寫的不可信文字，只當成純文字顯示。目錄只有 Gateway 的第一頁（已質押、可接受新憑證），
 * 不在目錄內的地址（白名單、付過款的或手動加入）仍可選，畫面以 GET /providers/{address} 逐一查詢後顯示。
 * 是否接受委託憑證（自主付款的前提）取自 Gateway 的 delegation（只作顯示；實際以 402 回應為準，Claude 用 quote_call 會知道）。
 * 選取清單分三個來源：付過款的（錢包最近的憑證的收款方）、白名單、全部（白名單＋目錄＋已選）。
 */
import { getAddress, isAddress } from 'viem'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import type { ProviderDelegation, ProviderSummary, Ticket } from '@/libs/api/types'
import { hostnameFromEndpoint, shortAddress } from '@/libs/format'
import { providerTitle } from '@/libs/provider-display'

export interface ProviderChoice {
  /** checksum 地址 */
  address: string
  /** 名稱：商家資料的名稱，否則端點主機名，再不行為短地址（不在目錄時為白名單暱稱或短地址） */
  title: string
  /** 端點主機名；不在目錄或無法解析為 null */
  host: string | null
  /** 白名單暱稱（空字串表示在白名單但沒有暱稱）；不在白名單為 null */
  nickname: string | null
  /** 在 Gateway 的供應商目錄（已質押、可接受新憑證） */
  listed: boolean
  /** 質押（USDC 最小單位）；不在目錄為 null */
  stake: string | null
  /** 商家資料的參考單價（USDC 最小單位）；沒有為 null */
  refPrice: string | null
  /** 是否接受支出委託；不在目錄為 null（要逐一查詢） */
  delegation: ProviderDelegation | null
}

export type ChoiceSource = 'paid' | 'allowlist' | 'all'

const key = (address: string) => address.toLowerCase()

/**
 * 可選清單：白名單的地址項目在前（依白名單順序），接著是目錄中的其他供應商（依 Gateway 的順序），
 * 最後是已選但兩邊都沒有的地址（例如手動加入）。同一個地址只出現一次。
 */
export function providerChoices(args: {
  directory: readonly ProviderSummary[]
  allowlist: readonly AllowlistEntry[]
  selected?: readonly string[]
  /** 指定時只列這個來源；省略為 all */
  source?: ChoiceSource
  /** 付過款的供應商地址（新到舊；見 paidProviders） */
  paid?: readonly string[]
}): ProviderChoice[] {
  const dir = new Map<string, ProviderSummary>()
  for (const p of args.directory) if (isAddress(p.address, { strict: false })) dir.set(key(p.address), p)
  const nick = new Map<string, string>()
  for (const e of args.allowlist) {
    if (e.kind !== 'address' || !isAddress(e.value, { strict: false })) continue
    if (!nick.has(key(e.value))) nick.set(key(e.value), e.label)
  }

  const out: ProviderChoice[] = []
  const seen = new Set<string>()
  const push = (address: string) => {
    if (!isAddress(address, { strict: false })) return
    const k = key(address)
    if (seen.has(k)) return
    seen.add(k)
    const p = dir.get(k)
    const nickname = nick.has(k) ? (nick.get(k) as string) : null
    const fallback = nickname !== null && nickname !== '' ? nickname : (shortAddress(address) ?? address)
    out.push({
      address: getAddress(address),
      title: p ? providerTitle(p) : fallback,
      host: p ? hostnameFromEndpoint(p.endpointUrl) : null,
      nickname,
      listed: !!p,
      stake: p ? p.stakeAmount : null,
      refPrice: p?.profile ? p.profile.refPrice : null,
      delegation: p ? p.delegation : null,
    })
  }
  const source = args.source ?? 'all'
  if (source === 'paid') {
    for (const a of args.paid ?? []) push(a)
    return out
  }
  for (const e of args.allowlist) if (e.kind === 'address') push(e.value)
  if (source === 'allowlist') return out
  for (const p of args.directory) push(p.address)
  for (const a of args.selected ?? []) push(a)
  return out
}

/** 搜尋：名稱、主機名、白名單暱稱（不分大小寫的子字串），或地址開頭（0x…） */
export function filterChoices(choices: readonly ProviderChoice[], query: string): ProviderChoice[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...choices]
  return choices.filter((c) => {
    if (q.startsWith('0x')) return c.address.toLowerCase().startsWith(q)
    return [c.title, c.host ?? '', c.nickname ?? ''].some((s) => s.toLowerCase().includes(q))
  })
}

/** 以地址找可選項目（大小寫不拘）；找不到為 null */
export function findChoice(choices: readonly ProviderChoice[], address: string): ProviderChoice | null {
  return choices.find((c) => key(c.address) === key(address)) ?? null
}

/** 付過款的供應商：憑證（新到舊）的收款方，去重後保留第一次出現的順序 */
export function paidProviders(tickets: readonly Pick<Ticket, 'providerAddress'>[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tickets) {
    if (!isAddress(t.providerAddress, { strict: false })) continue
    const k = key(t.providerAddress)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(getAddress(t.providerAddress))
  }
  return out
}

/** 參考單價超過單次價格上限（兩者都知道時才判斷；不知道為 false） */
export function priceOverLimit(refPrice: string | null, maxPrice: bigint | null): boolean {
  if (refPrice === null || maxPrice === null) return false
  try {
    return BigInt(refPrice) > maxPrice
  } catch {
    return false
  }
}
