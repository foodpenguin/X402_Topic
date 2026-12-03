import { AGENT_EVIDENCE_VERSION, AGENT_EVIDENCE_VERSION_V2, evidenceBundleHash, jcs, pickEvidenceBundle, verifyEvidenceBundleHash } from '@/libs/agent-evidence-hash'
import type { AgentCredentialInfo } from '@/libs/agent-service'

/**
 * 代理服務的證據，同步到瀏覽器本機並匯出（AGENT_APPROVAL_PLAN_2026-12.md §6.5「擁有者取得證據的方式」、AC-8 的前端部分）。
 *
 * 為什麼存在瀏覽器：爭議時擁有者要出示 SessionKey 授權、Voucher 與供應商簽的 Receipt；這些在代理服務（營運方）那裡，
 * 但營運方可能不在線上或不配合（AGENTS.md「降低信任依賴」）。主控台開啟時把證據抄一份到 IndexedDB，並提示匯出成檔案。
 *
 * 規則：
 *   - 以憑證編號（macaroonId）為鍵，**只增不刪**：這個模組沒有任何刪除的介面。
 *   - 合併是「逐筆聯集」，不是整份比較：Voucher、Receipt 以序號為鍵，無效 Receipt 與事件以內容為鍵。本機已有的條目
 *     一律保留；代理服務這次回傳的證據少了本機有的條目（營運方丟了資料），或同一個鍵的內容不同，本機的那一筆照樣保留、
 *     記下衝突（conflicts）並回報（outcome regressed／conflict），不會因為對方多了別的條目就整份換掉。
 *   - 存入前先重算證據包的 JCS 雜湊（libs/agent-evidence-hash.ts），與回應的 bundleHash 不符（或沒有）就標記為 unverified：
 *     照樣合併保存（只增不刪，不會因此丟掉任何東西），但介面會提示。雜湊只能發現傳輸或實作上的不一致，
 *     擋不住營運方自己算出相符的雜湊；真正的簽名驗證（Voucher、Receipt）發生在出示證據、爭議的時候。
 *   - 儲存層是介面（EvidenceStorage）：瀏覽器用 IndexedDB，IndexedDB 不可用（私密模式等）時改用記憶體實作，
 *     頁面仍能同步與匯出，只是關閉分頁後就消失；呼叫端要明確提示。
 *   - 與代理服務回應一致的部分原樣保存與匯出；合併後和代理服務那一版不同時（本機保留了對方沒有的條目），
 *     bundleHash 改成對合併結果重算的值，並以 mergedLocally 標記。
 *   - 證據不含任何私鑰；仍然屬於敏感資料（含供應商、金額與簽名），匯出的檔案請妥善保管。
 */

export const EVIDENCE_VERSION = AGENT_EVIDENCE_VERSION
/** 委託模式的證據包（v2，規格 §15.2）：本機同樣保存與匯出，與 v1 並存 */
export const EVIDENCE_VERSION_V2 = AGENT_EVIDENCE_VERSION_V2
export const EVIDENCE_EXPORT_VERSION = 'settle402-agent-evidence-export-v1'

// ── 型別 ────────────────────────────────────────────────────────────────────

export type EvidenceJson = Record<string, unknown>

export interface EvidenceRecord {
  /** 憑證編號（UUID，沒有時是雜湊）：鍵 */
  macaroonId: string
  /** 證據裡的擁有者地址（小寫）；用來在共用的瀏覽器上只顯示目前帳戶的證據 */
  owner: string | null
  /** 條目數（evidenceEntryCount）：覆蓋舊版的依據 */
  entries: number
  /** 第一次存下的時間（毫秒） */
  firstSyncedAtMs: number
  /** 這一版證據存入的時間（毫秒） */
  syncedAtMs: number
  /** 代理服務回傳的 JSON（與本機既有的條目逐筆合併後的結果）；沒有衝突時就是代理服務回傳的原樣 */
  evidence: EvidenceJson
  /**
   * 最近一次收到的證據包，雜湊是否與回應的 bundleHash 相符。舊版存的紀錄沒有這個欄位（讀取時視為未知）。
   */
  integrity?: 'verified' | 'unverified'
  /** 本機保留的條目與代理服務回傳的不一致（缺少或內容不同）的紀錄，累積、不重複；舊版存的紀錄沒有這個欄位 */
  conflicts?: EvidenceConflict[]
  /** 本機保存的內容含有代理服務最新一版沒有（或內容不同）的條目：bundleHash 是對合併結果重算的，不是代理服務簽發的 */
  mergedLocally?: boolean
}

export interface EvidenceConflict {
  /** vouchers、receipts、invalidReceipts、events，或單一欄位的名稱（credential、sessionKeyGrant…） */
  section: string
  /** 序號（seq 3）、欄位名稱，或內容的簡短識別 */
  key: string
  /** missing：代理服務這次沒有本機有的條目；differs：同一個鍵，內容不同（保留本機的） */
  kind: 'missing' | 'differs'
  atMs: number
}

export interface EvidenceStorage {
  readonly kind: 'indexeddb' | 'memory'
  list(): Promise<EvidenceRecord[]>
  get(macaroonId: string): Promise<EvidenceRecord | null>
  /**
   * 原子的「讀取、決定、寫入」：decide 收到目前的紀錄（沒有則 null），回傳要寫入的紀錄，或 null 表示保留不動。
   * decide 必須是同步函式（IndexedDB 的交易在等待非同步工作時會自動結束）。回傳實際寫入的紀錄，保留時回傳 null。
   * 刻意沒有 delete：證據只增不刪。
   */
  upsert(macaroonId: string, decide: (existing: EvidenceRecord | null) => EvidenceRecord | null): Promise<EvidenceRecord | null>
  /** 關閉底層連線（IndexedDB）；之後不能再用。重複呼叫是安全的 */
  close(): void
  getMeta(key: string): Promise<number | null>
  setMeta(key: string, value: number): Promise<void>
}

export class EvidenceStoreUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EvidenceStoreUnavailableError'
  }
}

export class EvidenceFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EvidenceFormatError'
  }
}

// ── 證據的檢查與比較 ────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * 證據的條目數：憑證本身、SessionKey 授權，加上所有 Voucher、Receipt、無效 Receipt 與狀態事件。
 * 證據只會增加（代理服務的證據只追加），所以條目數變多就代表有新版內容。
 */
export function evidenceEntryCount(evidence: EvidenceJson): number {
  let n = 0
  for (const key of ['vouchers', 'receipts', 'invalidReceipts', 'events']) {
    const v = evidence[key]
    if (Array.isArray(v)) n += v.length
  }
  if (evidence.credential !== null && evidence.credential !== undefined) n++
  if (evidence.sessionKeyGrant !== null && evidence.sessionKeyGrant !== undefined) n++
  // v2：委託（兩份簽名與登記交易）也是證據的一部分
  if (evidence.mandate !== null && evidence.mandate !== undefined) n++
  return n
}

const sameId = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

/**
 * 檢查代理服務回傳的證據：版本必須是 settle402-agent-evidence-v1，而且編號對得上我們要的那張。
 * 不合格就拋 EvidenceFormatError，不存入任何東西（避免把另一張或格式不明的內容存成這張的證據）。
 */
export function checkEvidence(raw: unknown, macaroonId: string): EvidenceJson {
  if (!isObject(raw)) throw new EvidenceFormatError('evidence is not an object')
  if (raw.version !== EVIDENCE_VERSION && raw.version !== EVIDENCE_VERSION_V2) throw new EvidenceFormatError(`unsupported evidence version: ${String(raw.version).slice(0, 40)}`)
  if (!sameId(raw.macaroonId, macaroonId) && !sameId(raw.macaroonIdHash, macaroonId)) throw new EvidenceFormatError('evidence macaroonId mismatch')
  return raw
}

/**
 * created：本機沒有，新增。updated：有新條目。unchanged：沒有任何差異。
 * regressed：代理服務這次的證據少了本機有的條目（本機保留）。conflict：同一個鍵的內容不同（本機保留）；優先於 regressed。
 */
export type MergeOutcome = 'created' | 'updated' | 'unchanged' | 'regressed' | 'conflict'

const SINGLE_FIELDS = ['chainId', 'macaroonId', 'macaroonIdHash', 'owner', 'provider', 'maxCap', 'price', 'expiresAt', 'credential', 'sessionKey', 'sessionKeyGrant', 'mandate', 'signer'] as const
/** 地址與編號大小寫不拘 */
const CASE_INSENSITIVE = new Set<string>(['macaroonId', 'macaroonIdHash', 'owner', 'provider', 'signer'])
const MAX_CONFLICTS = 100

function canon(v: unknown): string {
  try {
    return jcs(v)
  } catch {
    return JSON.stringify(v) ?? 'undefined'
  }
}

const absent = (v: unknown): boolean => v === undefined || v === null

function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (CASE_INSENSITIVE.has(field) && typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase()
  return canon(a) === canon(b)
}

/** Voucher 與 Receipt 的序號（Voucher 在 seq，Receipt 在 receipt.seq）；沒有就是 null，改以內容為鍵 */
function seqOf(section: 'vouchers' | 'receipts', item: unknown): string | null {
  if (!isObject(item)) return null
  const inner = section === 'receipts' && isObject(item.receipt) ? item.receipt.seq : undefined
  const raw = inner !== undefined ? inner : item.seq
  if (typeof raw === 'string' && /^\d{1,40}$/.test(raw)) return raw
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw)
  return null
}

const seqCompare = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)

interface SectionMerge {
  items: unknown[]
  conflicts: { section: string; key: string; kind: 'missing' | 'differs' }[]
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const shortKey = (c: string): string => (c.length > 60 ? `${c.slice(0, 57)}...` : c)

/**
 * 一個區段的逐筆聯集。以代理服務的順序為底，同一個鍵的內容不同就用本機的，再把本機獨有的條目補上。
 * 不會移除任何本機已有的條目。
 */
function mergeSection(section: 'vouchers' | 'receipts' | 'invalidReceipts' | 'events', local: unknown, remote: unknown): SectionMerge {
  const keyed = section === 'vouchers' || section === 'receipts'
  const keyOf = (item: unknown): { id: string; label: string } => {
    if (keyed) {
      const seq = seqOf(section, item)
      if (seq !== null) return { id: `seq:${seq}`, label: `seq ${seq}` }
    }
    const c = canon(item)
    return { id: `c:${c}`, label: shortKey(c) }
  }
  const localItems = asList(local)
  const remoteItems = asList(remote)
  const localMap = new Map<string, { item: unknown; label: string }>()
  for (const item of localItems) {
    const k = keyOf(item)
    if (!localMap.has(k.id)) localMap.set(k.id, { item, label: k.label })
  }
  const conflicts: SectionMerge['conflicts'] = []
  const out: unknown[] = []
  const seen = new Set<string>()
  for (const item of remoteItems) {
    const k = keyOf(item)
    if (seen.has(k.id)) continue
    seen.add(k.id)
    const mine = localMap.get(k.id)
    if (mine && canon(mine.item) !== canon(item)) {
      conflicts.push({ section, key: k.label, kind: 'differs' })
      out.push(mine.item)
    } else out.push(item)
  }
  let added = false
  for (const [id, mine] of Array.from(localMap.entries())) {
    if (seen.has(id)) continue
    conflicts.push({ section, key: mine.label, kind: 'missing' })
    out.push(mine.item)
    added = true
  }
  if (added) {
    if (keyed && out.every((i) => seqOf(section, i) !== null)) out.sort((a, b) => seqCompare(seqOf(section, a)!, seqOf(section, b)!))
    else if (!keyed && out.every((i) => isObject(i) && typeof i.at === 'number' && Number.isFinite(i.at))) out.sort((a, b) => (a as { at: number }).at - (b as { at: number }).at)
  }
  return { items: out, conflicts }
}

/**
 * 把代理服務這次回傳的證據併進本機的紀錄（逐筆聯集，見檔案開頭的規則）。
 * 回傳要寫入的紀錄（沒有任何變動就 null）與結果。必須是同步函式：IndexedDB 的 upsert 要在交易內呼叫它。
 * integrityOk 是 verifiesBundleHash 對這份回應的結果（呼叫端可先算好傳入；省略就在這裡算）。
 */
export function mergeEvidence(
  existing: EvidenceRecord | null,
  macaroonId: string,
  evidence: EvidenceJson,
  nowMs: number,
  integrityOk: boolean = verifiesBundleHash(evidence),
): { next: EvidenceRecord | null; outcome: MergeOutcome; conflicts: EvidenceConflict[]; contentChanged: boolean } {
  const integrity: 'verified' | 'unverified' = integrityOk ? 'verified' : 'unverified'
  if (existing === null) {
    const owner = typeof evidence.owner === 'string' ? evidence.owner.toLowerCase() : null
    const entries = evidenceEntryCount(evidence)
    return { next: { macaroonId, owner, entries, firstSyncedAtMs: nowMs, syncedAtMs: nowMs, evidence, integrity }, outcome: 'created', conflicts: [], contentChanged: true }
  }

  const local = existing.evidence
  const found: { section: string; key: string; kind: 'missing' | 'differs' }[] = []
  const merged: EvidenceJson = { ...evidence }

  for (const field of SINGLE_FIELDS) {
    const l = local[field]
    const r = evidence[field]
    if (absent(l)) continue // 本機沒有：用代理服務的（merged 已含）
    if (absent(r)) {
      merged[field] = l
      found.push({ section: field, key: field, kind: 'missing' })
    } else if (!sameValue(field, l, r)) {
      merged[field] = l
      found.push({ section: field, key: field, kind: 'differs' })
    }
  }
  for (const section of ['vouchers', 'receipts', 'invalidReceipts', 'events'] as const) {
    const m = mergeSection(section, local[section], evidence[section])
    // 兩邊都沒有這個區段時不憑空補上空陣列
    if (local[section] !== undefined || evidence[section] !== undefined) merged[section] = m.items
    found.push(...m.conflicts)
  }

  // 與代理服務那一版相比，合併結果多了或換了條目：bundleHash 不再是代理服務簽發的，改成對合併結果重算
  const remoteBundle = canon(pickEvidenceBundle(evidence))
  const mergedBundle = canon(pickEvidenceBundle(merged))
  const sameAsRemote = mergedBundle === remoteBundle
  const bundleChanged = mergedBundle !== canon(pickEvidenceBundle(local))
  let result: EvidenceJson = merged
  if (!sameAsRemote) {
    try {
      result = { ...merged, bundleHash: evidenceBundleHash(merged) }
    } catch {
      result = merged
    }
  }

  // 衝突紀錄：累積、不重複
  const prior = existing.conflicts ?? []
  const idOf = (c: { section: string; key: string; kind: string }): string => `${c.section}|${c.key}|${c.kind}`
  const known = new Set(prior.map(idOf))
  const fresh: EvidenceConflict[] = []
  for (const c of found) {
    if (known.has(idOf(c))) continue
    known.add(idOf(c))
    fresh.push({ ...c, atMs: nowMs })
  }
  const conflicts = [...prior, ...fresh].slice(-MAX_CONFLICTS)

  const outcome: MergeOutcome = found.some((c) => c.kind === 'differs') ? 'conflict' : found.length > 0 ? 'regressed' : bundleChanged ? 'updated' : 'unchanged'
  const flagChanged = existing.integrity !== integrity || (existing.mergedLocally ?? false) !== !sameAsRemote
  if (!bundleChanged && fresh.length === 0 && !flagChanged) return { next: null, outcome, conflicts: fresh, contentChanged: false }

  const next: EvidenceRecord = {
    macaroonId,
    owner: existing.owner ?? (typeof result.owner === 'string' ? result.owner.toLowerCase() : null),
    entries: evidenceEntryCount(result),
    firstSyncedAtMs: existing.firstSyncedAtMs,
    // 沒有新條目時（只是旗標或衝突紀錄變了）不當成「有新的證據存入」
    syncedAtMs: bundleChanged ? nowMs : existing.syncedAtMs,
    // 內容沒有變、也沒有本機獨有的條目時，沿用已存的版本（不因為 generatedAt 這類不屬於證據包的欄位更動而改寫）
    evidence: bundleChanged || !sameAsRemote ? result : existing.evidence,
    integrity,
    ...(conflicts.length > 0 ? { conflicts } : {}),
    ...(!sameAsRemote ? { mergedLocally: true } : {}),
  }
  return { next, outcome, conflicts: fresh, contentChanged: bundleChanged }
}

/** 回應帶的 bundleHash 是否與依規格重算的值相符；算不出來（內容不是純 JSON）算不符 */
export function verifiesBundleHash(evidence: EvidenceJson): boolean {
  try {
    return verifyEvidenceBundleHash(evidence)
  } catch {
    return false
  }
}

// ── 同步 ────────────────────────────────────────────────────────────────────

export interface SyncDeps {
  /** 目前登入的擁有者地址：最後同步時間依擁有者分開記 */
  owner: string
  listCredentials: () => Promise<AgentCredentialInfo[]>
  fetchEvidence: (macaroonId: string) => Promise<unknown>
  storage: EvidenceStorage
  now?: () => number
  /** 同時抓幾張（預設 3）：代理服務對主控台的請求有限流 */
  concurrency?: number
  /** 回傳 true 就不再開始新的請求（元件卸載時） */
  cancelled?: () => boolean
  onProgress?: (done: number, total: number) => void
}

export interface SyncResult {
  total: number
  created: number
  updated: number
  unchanged: number
  /** 代理服務這次回傳的證據少了本機有的條目；本機的條目保留（逐筆合併） */
  regressed: string[]
  /** 同一個序號（或欄位）的內容與本機保存的不同；保留本機的那一筆 */
  conflicted: string[]
  /** 證據包的雜湊與回應的 bundleHash 不符（或沒有 bundleHash）：照樣合併保存，但標記為未驗證 */
  unverified: string[]
  /** 這張沒同步成功（網路、格式不對、無法寫入）；error 是原始的例外，由呼叫端轉成說明 */
  failed: { macaroonId: string; error: unknown }[]
  /** 這一輪完成的時間 */
  finishedAtMs: number
  /** 這一輪是否被中途取消 */
  cancelled: boolean
}

export const lastSyncKey = (owner: string): string => `lastSync:${owner.toLowerCase()}`
export const lastAttemptKey = (owner: string): string => `lastAttempt:${owner.toLowerCase()}`

/**
 * 把這個擁有者的全部憑證證據同步到本機。清單抓不到時拋出（什麼都沒變）；單張失敗不影響其他張。
 * 「最後同步時間」只在每一張都成功時更新；有失敗時只更新「最後嘗試時間」，介面才不會把不完整的同步顯示成完成。
 */
export async function syncEvidence(deps: SyncDeps): Promise<SyncResult> {
  const now = deps.now ?? Date.now
  const credentials = await deps.listCredentials()
  const ids = Array.from(new Set(credentials.map((c) => c.macaroonId)))
  const result: SyncResult = { total: ids.length, created: 0, updated: 0, unchanged: 0, regressed: [], conflicted: [], unverified: [], failed: [], finishedAtMs: now(), cancelled: false }
  let next = 0
  let done = 0
  const worker = async () => {
    for (;;) {
      if (deps.cancelled?.()) {
        result.cancelled = true
        return
      }
      const index = next++
      if (index >= ids.length) return
      const id = ids[index]
      try {
        const evidence = checkEvidence(await deps.fetchEvidence(id), id)
        const stamp = now()
        const integrityOk = verifiesBundleHash(evidence)
        if (!integrityOk) result.unverified.push(id)
        const box = { outcome: 'unchanged' as MergeOutcome, contentChanged: false }
        await deps.storage.upsert(id, (existing) => {
          const merged = mergeEvidence(existing, id, evidence, stamp, integrityOk)
          box.outcome = merged.outcome
          box.contentChanged = merged.contentChanged
          return merged.next
        })
        if (box.outcome === 'created') result.created++
        else if (box.outcome === 'updated') result.updated++
        else if (box.contentChanged && (box.outcome === 'regressed' || box.outcome === 'conflict')) result.updated++
        else result.unchanged++
        if (box.outcome === 'regressed') result.regressed.push(id)
        else if (box.outcome === 'conflict') result.conflicted.push(id)
      } catch (error) {
        result.failed.push({ macaroonId: id, error })
      }
      done++
      deps.onProgress?.(done, ids.length)
    }
  }
  const workers = Math.max(1, Math.min(deps.concurrency ?? 3, ids.length || 1))
  await Promise.all(Array.from({ length: workers }, worker))
  result.finishedAtMs = now()
  if (!result.cancelled) {
    // 儲存層寫不進去（配額、私密模式）時，這裡也會拋出，由呼叫端顯示
    await deps.storage.setMeta(lastAttemptKey(deps.owner), result.finishedAtMs)
    if (result.failed.length === 0) await deps.storage.setMeta(lastSyncKey(deps.owner), result.finishedAtMs)
  }
  return result
}

/** 這個擁有者的證據（共用的瀏覽器上不顯示別的帳戶的），依存入時間新到舊 */
export async function listOwnerEvidence(storage: EvidenceStorage, owner: string): Promise<EvidenceRecord[]> {
  const o = owner.toLowerCase()
  return (await storage.list()).filter((r) => r.owner === o).sort((a, b) => b.syncedAtMs - a.syncedAtMs || a.macaroonId.localeCompare(b.macaroonId))
}

// ── 清單的列（畫面用） ───────────────────────────────────────────────────────

export interface EvidenceRow {
  macaroonId: string
  provider: string | null
  state: string | null
  calls: number | null
  /** 已花費（6 位小數的整數最小單位，字串） */
  spent: string | null
  expiresAtMs: number | null
  /** 本機保存的條目數；還沒存到本機是 null */
  entries: number | null
  syncedAtMs: number | null
  /** 本機已有這張的證據（可以匯出） */
  stored: boolean
  /** 最近一次同步這張失敗 */
  failed: boolean
  /** 本機保留的條目與代理服務的不一致（缺少或內容不同）的筆數；0 表示沒有 */
  conflicts: number
  /** 最近一次收到的證據包雜湊是否相符；舊紀錄或還沒存到本機是 null */
  integrity: 'verified' | 'unverified' | null
  /** 本機保存的內容含有代理服務最新一版沒有的條目 */
  mergedLocally: boolean
  /** 由委派金鑰簽發（支出委託）；證據是 v2 */
  delegated: boolean
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const msOrNull = (v: unknown): number | null => {
  if (typeof v !== 'string') return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 合併「代理服務這次回傳的憑證清單」與「本機保存的證據」：清單上有的依清單順序在前（狀態以服務最新的為準），
 * 只存在本機的（例如代理服務已經不再列出，或這次沒有登入）接在後面。證據只增不刪，所以本機的一定看得到。
 */
export function buildEvidenceRows(credentials: AgentCredentialInfo[] | null, records: EvidenceRecord[], failedIds: ReadonlySet<string> = new Set()): EvidenceRow[] {
  const byId = new Map(records.map((r) => [r.macaroonId, r]))
  const rows: EvidenceRow[] = []
  const seen = new Set<string>()
  for (const c of credentials ?? []) {
    if (seen.has(c.macaroonId)) continue
    seen.add(c.macaroonId)
    const r = byId.get(c.macaroonId)
    rows.push({
      macaroonId: c.macaroonId,
      provider: c.provider,
      state: c.state,
      calls: c.calls,
      spent: c.spent,
      expiresAtMs: c.expiresAtMs,
      entries: r ? r.entries : null,
      syncedAtMs: r ? r.syncedAtMs : null,
      stored: r !== undefined,
      failed: failedIds.has(c.macaroonId),
      conflicts: r?.conflicts?.length ?? 0,
      integrity: r?.integrity ?? null,
      mergedLocally: r?.mergedLocally === true,
      delegated: c.delegated || r?.evidence.version === EVIDENCE_VERSION_V2,
    })
  }
  for (const r of records) {
    if (seen.has(r.macaroonId)) continue
    const e = r.evidence
    rows.push({
      macaroonId: r.macaroonId,
      provider: strOrNull(e.provider),
      state: strOrNull(e.state),
      calls: typeof e.calls === 'number' ? e.calls : null,
      spent: strOrNull(e.cumulative),
      expiresAtMs: msOrNull(e.expiresAt),
      entries: r.entries,
      syncedAtMs: r.syncedAtMs,
      stored: true,
      failed: failedIds.has(r.macaroonId),
      conflicts: r.conflicts?.length ?? 0,
      integrity: r.integrity ?? null,
      mergedLocally: r.mergedLocally === true,
      delegated: e.version === EVIDENCE_VERSION_V2,
    })
  }
  return rows
}

// ── 匯出 ────────────────────────────────────────────────────────────────────

const pad = (n: number): string => String(n).padStart(2, '0')

/** 檔名用的 UTC 時間：20261202-153045 */
export function exportStamp(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

/** 單張：檔案內容就是代理服務回傳的證據 JSON（原樣、縮排 2 格） */
export function exportOne(record: EvidenceRecord): { filename: string; text: string } {
  // macaroonId 已經過 MACAROON_ID_RE 檢查（UUID 或 0x 雜湊），可以直接放進檔名
  return { filename: `settle402-evidence-${record.macaroonId.toLowerCase()}.json`, text: JSON.stringify(record.evidence, null, 2) }
}

/** 全部：一個檔案，含匯出時間、擁有者與每張憑證的證據（原樣） */
export function exportAll(records: EvidenceRecord[], owner: string, nowMs: number): { filename: string; text: string } {
  const body = {
    version: EVIDENCE_EXPORT_VERSION,
    exportedAt: new Date(nowMs).toISOString(),
    owner: owner.toLowerCase(),
    count: records.length,
    items: records.map((r) => ({
      macaroonId: r.macaroonId,
      firstSyncedAt: new Date(r.firstSyncedAtMs).toISOString(),
      syncedAt: new Date(r.syncedAtMs).toISOString(),
      evidence: r.evidence,
      // 只有在有狀況時才帶：本機合併過、有衝突或雜湊不符
      ...(r.mergedLocally ? { mergedLocally: true } : {}),
      ...(r.conflicts && r.conflicts.length > 0 ? { conflicts: r.conflicts.map((c) => ({ section: c.section, key: c.key, kind: c.kind, at: new Date(c.atMs).toISOString() })) } : {}),
      ...(r.integrity === 'unverified' ? { integrity: 'unverified' } : {}),
    })),
  }
  return { filename: `settle402-evidence-all-${exportStamp(nowMs)}.json`, text: JSON.stringify(body, null, 2) }
}

// ── 記憶體實作（IndexedDB 不可用時的備援，以及測試） ─────────────────────────

export function createMemoryEvidenceStorage(): EvidenceStorage {
  const records = new Map<string, EvidenceRecord>()
  const meta = new Map<string, number>()
  const clone = <T,>(v: T): T => structuredClone(v)
  return {
    kind: 'memory',
    async list() {
      return Array.from(records.values()).map(clone)
    },
    async get(id) {
      const r = records.get(id)
      return r ? clone(r) : null
    },
    async upsert(id, decide) {
      const existing = records.get(id)
      const next = decide(existing ? clone(existing) : null)
      if (next === null) return null
      records.set(id, clone(next))
      return clone(next)
    },
    close() {},
    async getMeta(key) {
      return meta.get(key) ?? null
    },
    async setMeta(key, value) {
      meta.set(key, value)
    },
  }
}

// ── IndexedDB 實作 ───────────────────────────────────────────────────────────

export const EVIDENCE_DB_NAME = 'settle402-agent-evidence'
const DB_VERSION = 1
const STORE_EVIDENCE = 'evidence'
const STORE_META = 'meta'

function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('indexeddb request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb transaction aborted'))
  })
}

function defaultFactory(): IDBFactory | null {
  try {
    return typeof indexedDB === 'undefined' ? null : indexedDB
  } catch {
    // 某些瀏覽器在封鎖網站資料時，讀取 indexedDB 本身就會拋 SecurityError
    return null
  }
}

/**
 * 開啟 IndexedDB 的證據儲存。沒有 indexedDB、開啟失敗（私密模式、被封鎖）或試寫失敗都拋 EvidenceStoreUnavailableError，
 * 呼叫端改用記憶體實作並提示使用者。factory 省略時用瀏覽器的 indexedDB；傳入 null 表示「沒有」（測試可傳入替身）。
 */
export async function openIndexedDbEvidenceStorage(factory?: IDBFactory | null, dbName = EVIDENCE_DB_NAME): Promise<EvidenceStorage> {
  const f = factory === undefined ? defaultFactory() : factory
  if (!f) throw new EvidenceStoreUnavailableError('indexedDB is not available')
  let db: IDBDatabase
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false
      const open = f.open(dbName, DB_VERSION)
      open.onupgradeneeded = () => {
        const d = open.result
        if (!d.objectStoreNames.contains(STORE_EVIDENCE)) d.createObjectStore(STORE_EVIDENCE, { keyPath: 'macaroonId' })
        if (!d.objectStoreNames.contains(STORE_META)) d.createObjectStore(STORE_META)
      }
      open.onsuccess = () => {
        if (settled) {
          // 已經因為 blocked 放棄，之後才開成功：關掉這條連線，不要留著擋住別的分頁升級資料庫
          try {
            open.result.close()
          } catch {
            /* 已經不可用 */
          }
          return
        }
        settled = true
        resolve(open.result)
      }
      open.onerror = () => {
        if (settled) return
        settled = true
        reject(open.error ?? new Error('indexeddb open failed'))
      }
      open.onblocked = () => {
        if (settled) return
        settled = true
        reject(new Error('indexeddb open blocked'))
      }
    })
  } catch (error) {
    throw new EvidenceStoreUnavailableError(error instanceof Error ? error.message : 'indexeddb open failed')
  }
  // 有些瀏覽器的私密模式能開啟但寫入會失敗：先試寫一筆 meta，提早發現
  const storage = wrapDatabase(db)
  try {
    await storage.setMeta('probe', Date.now())
  } catch (error) {
    try {
      db.close()
    } catch {
      /* 已經不可用 */
    }
    throw new EvidenceStoreUnavailableError(error instanceof Error ? error.message : 'indexeddb write failed')
  }
  return storage
}

function wrapDatabase(db: IDBDatabase): EvidenceStorage {
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    try {
      db.close()
    } catch {
      /* 已經不可用 */
    }
  }
  // 別的分頁要升級資料庫（新版網站）時，必須放掉這條連線，否則對方會一直被擋住
  db.onversionchange = close
  const guard = (): void => {
    if (closed) throw new EvidenceStoreUnavailableError('indexedDB connection closed')
  }
  return {
    kind: 'indexeddb',
    close,
    async list() {
      guard()
      const tx = db.transaction(STORE_EVIDENCE, 'readonly')
      const all = await requestResult<EvidenceRecord[]>(tx.objectStore(STORE_EVIDENCE).getAll())
      return all
    },
    async get(id) {
      guard()
      const tx = db.transaction(STORE_EVIDENCE, 'readonly')
      const r = await requestResult<EvidenceRecord | undefined>(tx.objectStore(STORE_EVIDENCE).get(id))
      return r ?? null
    },
    async upsert(id, decide) {
      // 讀取與寫入在同一個 readwrite 交易裡：兩個分頁同時同步時，不會互相覆蓋成較舊的版本
      guard()
      const tx = db.transaction(STORE_EVIDENCE, 'readwrite')
      const store = tx.objectStore(STORE_EVIDENCE)
      const done = txDone(tx)
      let written: EvidenceRecord | null = null
      const getReq = store.get(id)
      getReq.onsuccess = () => {
        try {
          const next = decide((getReq.result as EvidenceRecord | undefined) ?? null)
          if (next !== null) {
            written = next
            store.put(next)
          }
        } catch {
          tx.abort()
        }
      }
      await done
      return written
    },
    async getMeta(key) {
      guard()
      const tx = db.transaction(STORE_META, 'readonly')
      const v = await requestResult<unknown>(tx.objectStore(STORE_META).get(key))
      return typeof v === 'number' ? v : null
    },
    async setMeta(key, value) {
      guard()
      const tx = db.transaction(STORE_META, 'readwrite')
      tx.objectStore(STORE_META).put(value, key)
      await txDone(tx)
    },
  }
}

/** 開啟儲存：優先 IndexedDB，不可用時退回記憶體並回報原因（persistent: false） */
export async function openEvidenceStorage(factory?: IDBFactory | null): Promise<{ storage: EvidenceStorage; persistent: boolean; reason: string | null }> {
  try {
    const storage = await openIndexedDbEvidenceStorage(factory)
    return { storage, persistent: true, reason: null }
  } catch (error) {
    return { storage: createMemoryEvidenceStorage(), persistent: false, reason: error instanceof Error ? error.message : 'unavailable' }
  }
}
