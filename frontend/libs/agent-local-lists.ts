import { t } from '@/libs/i18n'
import { browserStorage, checksumOrNull, MAX_LABEL, sanitizeLabel, type StorageLike } from '@/libs/agents'

/**
 * 瀏覽器本機的兩份清單（AGENT_APPROVAL_PLAN_2026-12 決定 6、第 2.2 節第 3 點、第 7 節第 4 點）：
 *   - 常用供應商：地址與備註。付款核准頁用它判斷「這個供應商是不是你自己加過的」；不在清單內就強警示。
 *   - exact 的「主機 → 收款地址」表：exact 的收款地址是代理服務轉述的，瀏覽器受 CORS 限制讀不到第三方的 402 回應，
 *     只能拿這張表核對；主機不在表中、或表中的收款地址與請求不同，就強警示並要求手動確認。
 * 兩份清單只存在這個瀏覽器的 localStorage，不傳給代理服務或 Gateway；這個模組不處理任何私鑰。
 * 瀏覽器可能清掉網站資料，所以提供匯出與匯入（JSON 檔，嚴格驗證）。
 *
 * 清單依鏈分開保存（供應商的註冊與收款地址的意義都是某條鏈上的）。讀寫一律 try/catch：
 * localStorage 不能用時（隱私模式、被封鎖）頁面照常可用，只是不記得。
 * 純函式，不含 React，可直接以 node 測試；React 的接線在 libs/hooks/useAgentLocalLists.ts。
 */

export const LISTS_KIND = 'settle402-agent-lists'
export const LISTS_VERSION = 1
export const MAX_PROVIDERS = 200
export const MAX_PAYEES = 200
const MAX_HOST_LENGTH = 253 + 6

export interface FavoriteProvider {
  /** EIP-55 位址 */
  address: string
  /** 備註（可以是空字串） */
  label: string
  addedAt: number
}

export interface PayeeEntry {
  /** 正規化的主機：小寫、不含結尾的點、非預設埠時帶 :port（normalizeHost） */
  host: string
  /** 這個主機的收款地址（EIP-55） */
  address: string
  label: string
  addedAt: number
}

export interface AgentLocalLists {
  providers: FavoriteProvider[]
  payees: PayeeEntry[]
}

export const EMPTY_LISTS: AgentLocalLists = { providers: [], payees: [] }

export function listsStorageKey(chainId: number): string {
  return `settle402:agent-lists:${chainId}`
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const lower = (s: string) => s.toLowerCase()

// ── 主機的正規化 ────────────────────────────────────────────────────────────

/**
 * 把使用者輸入的主機或網址正規化成表的鍵：只取 host（含非預設埠），小寫，去掉結尾的點。
 * 接受 "api.example.com"、"api.example.com:8443"、"https://api.example.com/v1/x?y=1"；
 * 拒絕空字串、含空白或控制字元、帳號密碼、非 http(s) 的網址、無法解析的字串。
 * IDN 會轉成 punycode（URL 的行為），避免外觀相似的網域在表中看起來一樣。
 */
export function normalizeHost(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const text = input.trim()
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.length > 2048 || /[\s\u0000-\u001f\u007f-\u009f]/.test(text)) return null
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`
  let u: URL
  try {
    u = new URL(withScheme)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username !== '' || u.password !== '') return null
  const hostname = u.hostname.replace(/\.+$/, '')
  if (hostname === '' || hostname.length > MAX_HOST_LENGTH) return null
  return `${hostname}${u.port ? `:${u.port}` : ''}`
}

// ── 讀寫 ────────────────────────────────────────────────────────────────────

function cleanProvider(raw: unknown): FavoriteProvider | null {
  if (!isObject(raw)) return null
  const address = checksumOrNull(raw.address)
  if (!address) return null
  return { address, label: sanitizeLabel(raw.label), addedAt: typeof raw.addedAt === 'number' && Number.isSafeInteger(raw.addedAt) && raw.addedAt >= 0 ? raw.addedAt : 0 }
}

function cleanPayee(raw: unknown): PayeeEntry | null {
  if (!isObject(raw)) return null
  const host = normalizeHost(raw.host)
  const address = checksumOrNull(raw.address)
  if (!host || !address) return null
  return { host, address, label: sanitizeLabel(raw.label), addedAt: typeof raw.addedAt === 'number' && Number.isSafeInteger(raw.addedAt) && raw.addedAt >= 0 ? raw.addedAt : 0 }
}

/** 讀出清單。讀不到或內容壞掉時回傳空清單；available=false 表示儲存空間不可用。壞掉的項目略過。 */
export function readLists(storage: StorageLike | null, chainId: number): { lists: AgentLocalLists; available: boolean } {
  if (!storage) return { lists: EMPTY_LISTS, available: false }
  try {
    const text = storage.getItem(listsStorageKey(chainId))
    if (!text) return { lists: EMPTY_LISTS, available: true }
    const value: unknown = JSON.parse(text)
    if (!isObject(value)) return { lists: EMPTY_LISTS, available: true }
    const providers: FavoriteProvider[] = []
    for (const raw of Array.isArray(value.providers) ? value.providers : []) {
      const e = cleanProvider(raw)
      if (e && !providers.some((p) => lower(p.address) === lower(e.address))) providers.push(e)
    }
    const payees: PayeeEntry[] = []
    for (const raw of Array.isArray(value.payees) ? value.payees : []) {
      const e = cleanPayee(raw)
      if (e && !payees.some((p) => p.host === e.host)) payees.push(e)
    }
    return { lists: { providers: providers.slice(0, MAX_PROVIDERS), payees: payees.slice(0, MAX_PAYEES) }, available: true }
  } catch {
    return { lists: EMPTY_LISTS, available: false }
  }
}

/** 寫入清單；失敗（空間不可用或已滿）回傳 false，頁面照常使用，只是不記得 */
export function writeLists(storage: StorageLike | null, chainId: number, lists: AgentLocalLists): boolean {
  if (!storage) return false
  try {
    storage.setItem(listsStorageKey(chainId), JSON.stringify({ version: LISTS_VERSION, providers: lists.providers, payees: lists.payees }))
    return true
  } catch {
    return false
  }
}

export { browserStorage }

// ── 編輯 ────────────────────────────────────────────────────────────────────

export type ListEditReason = 'bad_address' | 'bad_host' | 'duplicate' | 'full'
export type ListEdit = { ok: true; lists: AgentLocalLists } | { ok: false; reason: ListEditReason }

export function listEditMessage(reason: ListEditReason): string {
  switch (reason) {
    case 'bad_address':
      return t("地址不正確（大小寫混用時 checksum 必須正確，也不能是零位址）。")
    case 'bad_host':
      return t("主機不正確：請輸入像 api.example.com 的主機名稱，或貼上完整網址。")
    case 'duplicate':
      return t("這個項目已經在清單裡。")
    case 'full':
      return t("清單已滿。")
  }
}

export function addProvider(lists: AgentLocalLists, input: { address: string; label?: string }, now: number): ListEdit {
  const address = checksumOrNull(typeof input.address === 'string' ? input.address.trim() : input.address)
  if (!address) return { ok: false, reason: 'bad_address' }
  if (lists.providers.some((p) => lower(p.address) === lower(address))) return { ok: false, reason: 'duplicate' }
  if (lists.providers.length >= MAX_PROVIDERS) return { ok: false, reason: 'full' }
  return { ok: true, lists: { ...lists, providers: [...lists.providers, { address, label: sanitizeLabel(input.label), addedAt: now }] } }
}

export function removeProvider(lists: AgentLocalLists, address: string): AgentLocalLists {
  return { ...lists, providers: lists.providers.filter((p) => lower(p.address) !== lower(address)) }
}

/** 新增一筆「主機 → 收款地址」。同一個主機已經有收款地址時回 duplicate（要改請先移除，避免不小心覆蓋）。 */
export function addPayee(lists: AgentLocalLists, input: { host: string; address: string; label?: string }, now: number): ListEdit {
  const host = normalizeHost(input.host)
  if (!host) return { ok: false, reason: 'bad_host' }
  const address = checksumOrNull(typeof input.address === 'string' ? input.address.trim() : input.address)
  if (!address) return { ok: false, reason: 'bad_address' }
  if (lists.payees.some((p) => p.host === host)) return { ok: false, reason: 'duplicate' }
  if (lists.payees.length >= MAX_PAYEES) return { ok: false, reason: 'full' }
  return { ok: true, lists: { ...lists, payees: [...lists.payees, { host, address, label: sanitizeLabel(input.label), addedAt: now }] } }
}

export function removePayee(lists: AgentLocalLists, host: string): AgentLocalLists {
  return { ...lists, payees: lists.payees.filter((p) => p.host !== host) }
}

// ── 查詢（給付款核准頁用）───────────────────────────────────────────────────

export function findProvider(lists: AgentLocalLists, address: string): FavoriteProvider | null {
  return lists.providers.find((p) => lower(p.address) === lower(address)) ?? null
}

export type PayeeCheck =
  /** 主機在表中，收款地址相同 */
  | { status: 'match'; entry: PayeeEntry }
  /** 主機在表中，但收款地址與請求不同：最強的警示 */
  | { status: 'mismatch'; entry: PayeeEntry }
  /** 主機不在表中，或網址無法解析：強警示，要求手動確認 */
  | { status: 'unknown'; host: string | null }

/** 用本機的表核對 exact 的收款地址。urlOrHost 可以是完整網址或主機。 */
export function checkPayee(lists: AgentLocalLists, urlOrHost: string, payTo: string): PayeeCheck {
  const host = normalizeHost(urlOrHost)
  if (!host) return { status: 'unknown', host: null }
  const entry = lists.payees.find((p) => p.host === host)
  if (!entry) return { status: 'unknown', host }
  return lower(entry.address) === lower(payTo) ? { status: 'match', entry } : { status: 'mismatch', entry }
}

// ── 匯出與匯入 ──────────────────────────────────────────────────────────────

export function exportLists(lists: AgentLocalLists, chainId: number, now: Date): string {
  return `${JSON.stringify(
    {
      kind: LISTS_KIND,
      version: LISTS_VERSION,
      chainId,
      exportedAt: now.toISOString(),
      providers: lists.providers.map((p) => ({ address: p.address, label: p.label, addedAt: p.addedAt })),
      payees: lists.payees.map((p) => ({ host: p.host, address: p.address, label: p.label, addedAt: p.addedAt })),
    },
    null,
    2
  )}\n`
}

export type ListImportReason =
  | 'invalid_json'
  | 'not_lists'
  | 'bad_version'
  | 'wrong_chain'
  | 'unknown_field'
  | 'bad_entries'
  | 'bad_address'
  | 'bad_host'
  | 'bad_label'
  | 'bad_time'
  | 'duplicate'
  | 'too_many'
  | 'empty'

export type ListImportParse = { ok: true; lists: AgentLocalLists } | { ok: false; reason: ListImportReason; detail?: string }

export function listImportMessage(reason: ListImportReason, detail?: string): string {
  const where = detail ? ` [${detail}]` : ''
  switch (reason) {
    case 'invalid_json':
      return t("不是合法的 JSON 檔案。")
    case 'not_lists':
      return t("檔案內容不是 Settle402 的本機清單備份。")
    case 'bad_version':
      return t("不支援這個版本的檔案（version 必須是 1）。")
    case 'wrong_chain':
      return t("這份檔案是為另一條鏈（chainId {0}）匯出的，目前是 {1}，沒有匯入。", detail?.split(',')[0] ?? '?', detail?.split(',')[1] ?? '?')
    case 'unknown_field':
      return t("檔案裡有無法辨識的欄位{0}，沒有匯入。", where)
    case 'bad_entries':
      return t("檔案裡的清單格式不對{0}，沒有匯入。", where)
    case 'bad_address':
      return t("檔案裡有不正確的地址{0}（大小寫混用時 checksum 必須正確，也不能是零位址），沒有匯入。", where)
    case 'bad_host':
      return t("檔案裡有不正確的主機{0}，沒有匯入。", where)
    case 'bad_label':
      return t("檔案裡有不正確的備註{0}，沒有匯入。", where)
    case 'bad_time':
      return t("檔案裡有不正確的時間欄位{0}，沒有匯入。", where)
    case 'duplicate':
      return t("檔案裡有重複的項目{0}，沒有匯入。", where)
    case 'too_many':
      return t("檔案裡的項目太多（供應商最多 {0} 筆、收款表最多 {1} 筆），沒有匯入。", MAX_PROVIDERS, MAX_PAYEES)
    case 'empty':
      return t("檔案裡沒有可以匯入的項目。")
  }
}

const TOP_FIELDS = ['kind', 'version', 'chainId', 'exportedAt', 'providers', 'payees']
const PROVIDER_FIELDS = ['address', 'label', 'addedAt']
const PAYEE_FIELDS = ['host', 'address', 'label', 'addedAt']

function unknownKey(rec: Record<string, unknown>, allowed: string[]): string | null {
  return Object.keys(rec).find((k) => !allowed.includes(k)) ?? null
}

/** 備註：必須是字串，不含控制字元，最多 MAX_LABEL 個字（匯入時不默默截斷，超過就拒絕）；缺少視為空字串 */
function strictLabel(v: unknown): string | null {
  if (v === undefined) return ''
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (Array.from(trimmed).length > MAX_LABEL) return null
  // sanitizeLabel 會去掉控制字元：和原文不同就代表含有控制字元
  return sanitizeLabel(trimmed) === trimmed ? trimmed : null
}

function strictTime(v: unknown): number | null {
  if (v === undefined) return 0
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

/**
 * 嚴格解析匯入的檔案。任何一個項目有問題整份都不匯入（這是核對收款方用的清單，不能默默略過壞項目）：
 * 頂層與每筆只允許已知的欄位；地址必須是合法地址（大小寫混用時 checksum 要對、不能是零位址）；
 * 主機必須已經是正規化的形式（和匯出的一樣）；同一份檔案內不可有重複的地址或主機；chainId 必須等於目前的鏈。
 */
export function parseListsBackup(text: string, chainId: number): ListImportParse {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
  if (!isObject(value) || value.kind !== LISTS_KIND) return { ok: false, reason: 'not_lists' }
  if (value.version !== LISTS_VERSION) return { ok: false, reason: 'bad_version' }
  const extra = unknownKey(value, TOP_FIELDS)
  if (extra) return { ok: false, reason: 'unknown_field', detail: extra }
  if (value.chainId !== chainId) return { ok: false, reason: 'wrong_chain', detail: `${String(value.chainId)},${chainId}` }
  if (value.exportedAt !== undefined && (typeof value.exportedAt !== 'string' || !Number.isFinite(Date.parse(value.exportedAt)))) {
    return { ok: false, reason: 'bad_time', detail: 'exportedAt' }
  }
  if (!Array.isArray(value.providers) || !Array.isArray(value.payees)) return { ok: false, reason: 'bad_entries' }
  if (value.providers.length > MAX_PROVIDERS || value.payees.length > MAX_PAYEES) return { ok: false, reason: 'too_many' }

  const providers: FavoriteProvider[] = []
  for (let i = 0; i < value.providers.length; i++) {
    const raw: unknown = value.providers[i]
    const at = `providers[${i}]`
    if (!isObject(raw)) return { ok: false, reason: 'bad_entries', detail: at }
    const field = unknownKey(raw, PROVIDER_FIELDS)
    if (field) return { ok: false, reason: 'unknown_field', detail: `${at}.${field}` }
    const address = checksumOrNull(raw.address)
    if (!address) return { ok: false, reason: 'bad_address', detail: at }
    const label = strictLabel(raw.label)
    if (label === null) return { ok: false, reason: 'bad_label', detail: at }
    const addedAt = strictTime(raw.addedAt)
    if (addedAt === null) return { ok: false, reason: 'bad_time', detail: at }
    if (providers.some((p) => lower(p.address) === lower(address))) return { ok: false, reason: 'duplicate', detail: at }
    providers.push({ address, label, addedAt })
  }

  const payees: PayeeEntry[] = []
  for (let i = 0; i < value.payees.length; i++) {
    const raw: unknown = value.payees[i]
    const at = `payees[${i}]`
    if (!isObject(raw)) return { ok: false, reason: 'bad_entries', detail: at }
    const field = unknownKey(raw, PAYEE_FIELDS)
    if (field) return { ok: false, reason: 'unknown_field', detail: `${at}.${field}` }
    const host = normalizeHost(raw.host)
    // 主機必須就是正規化後的形式：檔案裡的 "API.Example.com/path" 這類寫法不接受，避免匯入後表的鍵和使用者以為的不同
    if (!host || host !== raw.host) return { ok: false, reason: 'bad_host', detail: at }
    const address = checksumOrNull(raw.address)
    if (!address) return { ok: false, reason: 'bad_address', detail: at }
    const label = strictLabel(raw.label)
    if (label === null) return { ok: false, reason: 'bad_label', detail: at }
    const addedAt = strictTime(raw.addedAt)
    if (addedAt === null) return { ok: false, reason: 'bad_time', detail: at }
    if (payees.some((p) => p.host === host)) return { ok: false, reason: 'duplicate', detail: at }
    payees.push({ host, address, label, addedAt })
  }
  if (providers.length === 0 && payees.length === 0) return { ok: false, reason: 'empty' }
  return { ok: true, lists: { providers, payees } }
}

// ── 合併（衝突時讓使用者選擇）───────────────────────────────────────────────

export type MergeChoice = 'keep' | 'replace'

export type MergeConflict =
  | { key: string; kind: 'provider'; current: FavoriteProvider; incoming: FavoriteProvider }
  | { key: string; kind: 'payee'; current: PayeeEntry; incoming: PayeeEntry }

export interface MergePlan {
  /** 現有清單裡沒有的項目（直接加入，不需要選擇） */
  addProviders: FavoriteProvider[]
  addPayees: PayeeEntry[]
  /** 現有清單裡已有、內容完全相同的項目數 */
  same: number
  /** 同一個鍵但內容不同：供應商是備註不同，收款表是收款地址不同（或備註不同） */
  conflicts: MergeConflict[]
}

export const providerKey = (address: string) => `provider:${lower(address)}`
export const payeeKey = (host: string) => `payee:${host}`

export function planMerge(current: AgentLocalLists, incoming: AgentLocalLists): MergePlan {
  const plan: MergePlan = { addProviders: [], addPayees: [], same: 0, conflicts: [] }
  for (const inc of incoming.providers) {
    const cur = findProvider(current, inc.address)
    if (!cur) plan.addProviders.push(inc)
    else if (cur.label === inc.label) plan.same++
    else plan.conflicts.push({ key: providerKey(inc.address), kind: 'provider', current: cur, incoming: inc })
  }
  for (const inc of incoming.payees) {
    const cur = current.payees.find((p) => p.host === inc.host)
    if (!cur) plan.addPayees.push(inc)
    else if (lower(cur.address) === lower(inc.address) && cur.label === inc.label) plan.same++
    else plan.conflicts.push({ key: payeeKey(inc.host), kind: 'payee', current: cur, incoming: inc })
  }
  return plan
}

/**
 * 套用合併。新項目加入（超過上限的不加，計入 overflow）；衝突依 choices 處理：選 'replace' 才換成檔案裡的，
 * 沒有選擇的衝突一律保留現有的（預設不覆蓋）。
 */
export function applyMerge(
  current: AgentLocalLists,
  plan: MergePlan,
  choices: Record<string, MergeChoice | undefined>
): { lists: AgentLocalLists; added: number; replaced: number; kept: number; overflow: number } {
  let providers = [...current.providers]
  let payees = [...current.payees]
  let added = 0
  let overflow = 0
  for (const p of plan.addProviders) {
    if (providers.some((x) => lower(x.address) === lower(p.address))) continue
    if (providers.length >= MAX_PROVIDERS) overflow++
    else {
      providers.push(p)
      added++
    }
  }
  for (const p of plan.addPayees) {
    if (payees.some((x) => x.host === p.host)) continue
    if (payees.length >= MAX_PAYEES) overflow++
    else {
      payees.push(p)
      added++
    }
  }
  let replaced = 0
  let kept = 0
  for (const c of plan.conflicts) {
    if (choices[c.key] !== 'replace') {
      kept++
      continue
    }
    if (c.kind === 'provider') providers = providers.map((p) => (lower(p.address) === lower(c.incoming.address) ? c.incoming : p))
    else payees = payees.map((p) => (p.host === c.incoming.host ? c.incoming : p))
    replaced++
  }
  return { lists: { providers, payees }, added, replaced, kept, overflow }
}
