import { getAddress, isAddress } from 'viem'
import { hostnameFromEndpoint } from '@/libs/format'

/**
 * 「Claude 代理」的白名單（純函式，不含 React）：擁有者把常用的付款對象存在代理服務，
 * 每筆以「地址」或「網址的主機」擇一指定，另可取一個暱稱。
 *
 * 規則：
 *   - 輸入的正規化與代理服務一致：地址存成 EIP-55；網址只留 `new URL(x).host`（小寫、punycode、非預設埠才帶埠），
 *     沒有協定時當成 https://，帶帳密、非 http(s)、含空白的一律拒絕。
 *   - 比對：地址不分大小寫；網址以主機（含埠）完全相等，不做子網域或萬用字元比對。
 *     `hostnameFromEndpoint` 會截斷過長的主機（加上「…」），被截斷的主機不能拿來比對。
 *   - 代理服務只是半可信：從它收到的清單逐筆檢查，格式不對的丟掉；暱稱只當顯示文字。
 * 白名單只影響「要不要再勾選確認」，不繞過任何擋下核准的檢查（見 libs/agent-approval-flow.ts）。
 */

export type AllowlistKind = 'address' | 'url'

export interface AllowlistEntry {
  id: string
  kind: AllowlistKind
  /** address：EIP-55 位址；url：主機（含非預設埠） */
  value: string
  /** 暱稱，沒有時為空字串 */
  label: string
  createdAt: string
}

/** 暱稱長度上限（與代理服務相同；超過會被 400 拒絕） */
export const ALLOWLIST_LABEL_MAX = 32
/** 單一清單最多收幾筆（代理服務上限 200；多收的丟掉，避免異常的回應拖垮畫面） */
const ENTRIES_PARSE_MAX = 500

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const HEX_PREFIX_RE = /^0x[0-9a-fA-F]*$/
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g

export type AllowlistInputError = 'empty' | 'bad_address' | 'bad_url'
export type AllowlistInput = { kind: 'address'; value: string } | { kind: 'url'; value: string } | { error: AllowlistInputError }

/** 位址的正規化：只含大寫或只含小寫的十六進位直接接受；大小寫混用時校驗碼要對（打錯字就拒絕）。 */
function normalizeAddress(text: string): string | null {
  if (!ADDRESS_RE.test(text)) return null
  const body = text.slice(2)
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase()
  if (mixed && !isAddress(text)) return null
  return isAddress(text, { strict: false }) ? getAddress(text.toLowerCase()) : null
}

/** 網址或主機 → 主機（`URL.host`）；不合規回傳 null。 */
function normalizeHost(text: string): string | null {
  if (text === '' || text.length > 2048 || /\s/.test(text)) return null
  const withScheme = SCHEME_RE.test(text) ? text : `https://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  const host = url.host
  return host === '' || host.includes('…') ? null : host
}

/**
 * 使用者輸入的「地址或網址」：`0x` 加 40 個十六進位字元是地址，其他都當網址。
 * 以 `0x` 開頭、只有十六進位字元但長度不對的，視為打錯的地址（否則 `0x1234` 會被當成 IPv4 數字主機）。
 */
export function parseAllowlistInput(text: string): AllowlistInput {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') return { error: 'empty' }
  if (HEX_PREFIX_RE.test(trimmed)) {
    const address = normalizeAddress(trimmed)
    return address ? { kind: 'address', value: address } : { error: 'bad_address' }
  }
  const host = normalizeHost(trimmed)
  return host ? { kind: 'url', value: host } : { error: 'bad_url' }
}

/** 暱稱：去控制字元、頭尾空白，長度不超過上限 */
export function cleanAllowlistLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_RE, '').trim().slice(0, ALLOWLIST_LABEL_MAX)
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** 一筆從代理服務收到的項目；格式不對回傳 null。值以本機的規則再正規化一次，與 kind 不符的丟掉。 */
export function parseAllowlistEntry(raw: unknown): AllowlistEntry | null {
  if (!isObject(raw)) return null
  const { id, kind, value, createdAt } = raw
  if (typeof id !== 'string' || !ID_RE.test(id)) return null
  if (kind !== 'address' && kind !== 'url') return null
  if (typeof value !== 'string') return null
  const parsed = parseAllowlistInput(value)
  if ('error' in parsed || parsed.kind !== kind) return null
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) return null
  return { id, kind, value: parsed.value, label: cleanAllowlistLabel(raw.label), createdAt }
}

/** 清單（`{ entries: [...] }` 或陣列）：逐筆檢查，壞的丟掉；整體格式不對回傳空陣列。 */
export function parseAllowlistEntries(json: unknown): AllowlistEntry[] {
  const list = Array.isArray(json) ? json : isObject(json) && Array.isArray(json.entries) ? json.entries : []
  const out: AllowlistEntry[] = []
  for (const raw of list.slice(0, ENTRIES_PARSE_MAX)) {
    const entry = parseAllowlistEntry(raw)
    if (entry) out.push(entry)
  }
  return out
}

/**
 * 付款對象有沒有在白名單內，回傳第一筆符合的項目（依清單順序）。
 * address：不分大小寫比對地址項目；endpointUrl：取主機（含非預設埠）與網址項目完全相等。
 */
export function matchAllowlist(entries: readonly AllowlistEntry[], target: { address?: string | null; endpointUrl?: string | null }): AllowlistEntry | null {
  const address = typeof target.address === 'string' && isAddress(target.address, { strict: false }) ? target.address.toLowerCase() : null
  const rawHost = hostnameFromEndpoint(target.endpointUrl)
  // 過長的主機被截斷（含「…」）：不是完整的主機，不能比對
  const host = rawHost !== null && !rawHost.includes('…') ? rawHost.toLowerCase() : null
  for (const entry of entries) {
    if (entry.kind === 'address') {
      if (address !== null && entry.value.toLowerCase() === address) return entry
    } else if (host !== null && entry.value.toLowerCase() === host) {
      return entry
    }
  }
  return null
}

/** 清單與徽章上的顯示：有暱稱用暱稱，沒有就用值 */
export function allowlistName(entry: Pick<AllowlistEntry, 'label' | 'value'>): string {
  return entry.label !== '' ? entry.label : entry.value
}

/** 地址縮短成「0x1234…abcd」；主機超過 28 字元時保留頭尾。 */
export function shortenAllowlistValue(entry: Pick<AllowlistEntry, 'kind' | 'value'>): string {
  const { kind, value } = entry
  if (kind === 'address') return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value
  return value.length > 28 ? `${value.slice(0, 14)}…${value.slice(-12)}` : value
}
