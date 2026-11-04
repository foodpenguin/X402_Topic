import { t, lazy } from '@/libs/i18n'
/**
 * 結算證據的整批匯出（FIX_PLAN FP-1、N-10、F-7、F-4、N-9）。純函式：查詢、簽名、等待與時鐘都由呼叫端注入，
 * 可直接以 node 測試（libs/__tests__/evidence-export.test.mjs）。
 *
 * 檔案格式 settle402-evidence-export-v1：
 *   { format, exportedAt, provider, chainId, vault, filter, count, totalItems, complete, items: [{macaroonId, status, onChainStatus, evidence}] }
 *   - items[].evidence 是 Gateway 回傳的 x402-evidence-v3 證據包，原樣保存。
 *   - count = items 的筆數；totalItems = Gateway 最後一次回報的符合條件總數（不知道時為 null）。
 *   - complete = 是否已確定取得全部符合條件的證據；中途失敗、拒絕重新簽名或達到安全上限時為 false。
 * 後端的離線結算工具（Backend/scripts/provider-settle.js）讀同一個格式；前後端以
 * Backend/test/fixtures/evidence-export-v1.json 這份共用 fixture 核對，格式改變時兩邊一起改。
 *
 * 取得方式：
 *   - 游標分頁（`cursor`，依建立時間與 macaroonId 排序），資料在匯出期間變動也不漏不重。舊版 Gateway
 *     沒有回傳 nextCursor 時改以頁碼逐頁取得；那種情況下只要總數在途中變動就不標示為完整。
 *   - 節流在每分鐘 50 次以下（Gateway 的限流是 60 次）；429 依 Retry-After 等待後重試同一頁，已取得的資料保留。
 *   - AuthQuery 簽名的有效時間窗是 300 秒（Gateway 的 SIGNATURE_WINDOW_SECONDS），從簽名內的 timestamp 起算、
 *     以伺服器時間判斷。簽名的 timestamp 距校正後的伺服器時間滿 4 分鐘時才請錢包重簽（錢包確認花的時間也算在內）；
 *     使用者拒絕時停止並保留已取得的部分。重簽回來的帳戶與第一次不同時停止，不把兩個供應商的證據混在同一個檔案。
 *   - 單一頁遇到網路錯誤或 5xx 時重試一次再放棄。
 *   - 篩選「等待上鏈」或「尚未進入上鏈佇列」時，某張憑證在它所在的頁讀過之後才變成符合條件的狀態，就不會出現在
 *     檔案中（游標已經走過它）。完整備份請用「全部」。
 */
import { isApiError } from './api/errors'
import type { AuthHeaders, EvidencePage, EvidencePageQuery } from './api/funds'

export const EVIDENCE_EXPORT_FORMAT = 'settle402-evidence-export-v1'

export interface EvidenceItem {
  macaroonId: string
  status: string
  onChainStatus: string
  evidence: unknown
}

export interface EvidenceExportFile {
  format: typeof EVIDENCE_EXPORT_FORMAT
  exportedAt: string
  provider: string
  chainId: number
  vault: string
  /** 匯出範圍：ALL、PENDING（QUEUED＋SENDING）或 NONE */
  filter: string
  count: number
  totalItems: number | null
  complete: boolean
  items: EvidenceItem[]
}

/** 組出匯出檔。exportedAt 由呼叫端提供（測試以固定時間產生 fixture）。 */
export function buildEvidenceExport(args: {
  exportedAt: Date | string
  provider: string
  chainId: number
  vault: string
  filter: string
  items: readonly EvidenceItem[]
  totalItems: number | null
  complete: boolean
}): EvidenceExportFile {
  const exportedAt = typeof args.exportedAt === 'string' ? new Date(args.exportedAt) : args.exportedAt
  if (Number.isNaN(exportedAt.getTime())) throw new Error(t("exportedAt 不是合法的時間"))
  const items = args.items.map((item) => ({
    macaroonId: item.macaroonId,
    status: item.status,
    onChainStatus: item.onChainStatus,
    evidence: item.evidence,
  }))
  return {
    format: EVIDENCE_EXPORT_FORMAT,
    exportedAt: exportedAt.toISOString(),
    provider: args.provider,
    chainId: args.chainId,
    vault: args.vault,
    filter: args.filter,
    count: items.length,
    totalItems: args.totalItems,
    complete: args.complete,
    items,
  }
}

/** 匯出範圍。「等待上鏈」必須同時含 QUEUED 與 SENDING：交易在途或結果未知的憑證最需要備份（F-7）。 */
export const EVIDENCE_FILTERS = lazy(() => ([
  { value: 'ALL', label: t("全部（圈存中與已結算）"), statuses: null },
  { value: 'PENDING', label: t("等待上鏈（排隊中與交易在途）"), statuses: ['QUEUED', 'SENDING'] },
  { value: 'NONE', label: t("尚未進入上鏈佇列"), statuses: ['NONE'] },
] as const))

export type EvidenceFilter = (typeof EVIDENCE_FILTERS)[number]['value']

/** 查詢參數 onChainStatus（以逗號分隔）；全部時為 undefined。 */
export function onChainStatusParam(filter: string): string | undefined {
  const found = EVIDENCE_FILTERS.find((f) => f.value === filter)
  return found && found.statuses ? found.statuses.join(',') : undefined
}

// ── 逐頁取得 ────────────────────────────────────────────────────────────────

export const EXPORT_MAX_REQUESTS_PER_MINUTE = 50
/** 簽名時間窗 300 秒；滿 4 分鐘就重簽，留 1 分鐘給最後一個請求與時鐘誤差。 */
export const EXPORT_RESIGN_AFTER_MS = 240_000
/** 安全上限：超過時停止並標示不完整（不再默默截斷）。200 筆 × 500 頁 = 10 萬張憑證。 */
export const EXPORT_MAX_PAGES = 500
const MAX_CONSECUTIVE_429 = 10
const TRANSIENT_RETRY_MS = 3_000
const DEFAULT_RETRY_AFTER_SEC = 5

export type ExportStopReason = 'done' | 'error' | 'sign-rejected' | 'account-changed' | 'page-cap'

export interface EvidenceCollection {
  items: EvidenceItem[]
  /** Gateway 最後一次回報的總數 */
  totalItems: number | null
  complete: boolean
  stopReason: ExportStopReason
  /** 停止時的錯誤（stopReason 為 error 或 sign-rejected） */
  error: unknown
  /** false：舊版 Gateway，以頁碼分頁 */
  cursorMode: boolean
  requests: number
  signatures: number
}

export interface CollectEvidenceDeps {
  fetchPage: (query: EvidencePageQuery, auth: AuthHeaders) => Promise<EvidencePage>
  /** 請錢包簽 AuthQuery（macaroonId = "*"）；使用者拒絕時拋出 */
  sign: () => Promise<AuthHeaders>
  /** 已有的簽名（例如流程的第一步已簽好）；省略時第一個請求前先簽 */
  initialAuth?: AuthHeaders | null
  /**
   * 校正後的伺服器時間（Unix 秒），用來判斷簽名的年齡（簽名內的 timestamp 也以這個時鐘產生）。
   * 頁面傳入 `() => signatureTimestamp(meta, Date.now())`；省略時用 now()。
   */
  serverNowSec?: () => number
  /** 以逗號分隔的 onChainStatus；省略為全部 */
  onChainStatus?: string
  sleep: (ms: number) => Promise<void>
  now: () => number
  onProgress?: (progress: { fetched: number; totalItems: number | null; waitingSec?: number; resigning?: boolean }) => void
  maxRequestsPerMinute?: number
  resignAfterMs?: number
  maxPages?: number
  pageSize?: number
}

/** 重簽回來的帳戶與第一次不同（使用者在錢包換了帳戶）：停止，保留已取得的資料。 */
class AccountChanged extends Error {
  constructor() {
    super('account-changed')
  }
}

/** 重新簽名被拒絕或失敗（使用者在錢包按下取消、錢包斷線）：停止，保留已取得的資料。 */
class SignStop extends Error {
  original: unknown
  constructor(original: unknown) {
    super('sign-rejected')
    this.original = original
  }
}

/**
 * 逐頁取得全部證據。任何情況下都回傳已取得的資料（不拋出）；是否完整看 `complete`。
 */
export async function collectEvidence(deps: CollectEvidenceDeps): Promise<EvidenceCollection> {
  const minIntervalMs = Math.ceil(60_000 / Math.max(1, deps.maxRequestsPerMinute ?? EXPORT_MAX_REQUESTS_PER_MINUTE))
  const resignAfterMs = deps.resignAfterMs ?? EXPORT_RESIGN_AFTER_MS
  const maxPages = deps.maxPages ?? EXPORT_MAX_PAGES

  const items: EvidenceItem[] = []
  const seen = new Map<string, number>()
  let totalItems: number | null = null
  let requests = 0
  let signatures = 0
  let lastRequestAt: number | null = null
  let auth: AuthHeaders | null = deps.initialAuth ?? null
  const serverNowSec = deps.serverNowSec ?? (() => Math.floor(deps.now() / 1000))
  /** 匯出的是這個帳戶的證據；重簽回來的帳戶必須相同 */
  let account: string | null = auth ? auth.account.toLowerCase() : null

  const add = (rows: EvidencePage['data']) => {
    for (const row of rows) {
      const item: EvidenceItem = { macaroonId: row.macaroonId, status: row.status, onChainStatus: row.onChainStatus, evidence: row.evidence }
      const at = seen.get(row.macaroonId)
      // 頁碼分頁在資料變動時可能重複取得同一張；以最後一次取得的為準
      if (at === undefined) {
        seen.set(row.macaroonId, items.length)
        items.push(item)
      } else items[at] = item
    }
  }

  const ensureAuth = async (force = false): Promise<AuthHeaders> => {
    // 年齡＝校正後的伺服器時間 − 簽名內的 timestamp（不是錢包回應的時間：使用者在錢包裡考慮的時間也算）
    if (auth && !force && (serverNowSec() - auth.timestamp) * 1000 < resignAfterMs) return auth
    if (auth) deps.onProgress?.({ fetched: items.length, totalItems, resigning: true })
    let fresh: AuthHeaders
    try {
      fresh = await deps.sign()
    } catch (error) {
      throw new SignStop(error)
    }
    signatures += 1
    if (account !== null && fresh.account.toLowerCase() !== account) throw new AccountChanged()
    account = fresh.account.toLowerCase()
    auth = fresh
    return auth
  }

  /** 送出一頁的請求：節流、必要時重簽；429 依 Retry-After 等待後重試同一頁，簽名過期（401）重簽一次。 */
  const request = async (query: EvidencePageQuery): Promise<EvidencePage> => {
    let rateLimited = 0
    let resigned = false
    let transientRetried = false
    for (;;) {
      if (lastRequestAt !== null) {
        const wait = lastRequestAt + minIntervalMs - deps.now()
        if (wait > 0) await deps.sleep(wait)
      }
      const current = await ensureAuth()
      lastRequestAt = deps.now()
      requests += 1
      try {
        return await deps.fetchPage(query, current)
      } catch (error) {
        if (isApiError(error) && error.kind === 'http' && error.status === 429 && rateLimited < MAX_CONSECUTIVE_429) {
          rateLimited += 1
          const sec = error.retryAfterSec ?? DEFAULT_RETRY_AFTER_SEC
          deps.onProgress?.({ fetched: items.length, totalItems, waitingSec: sec })
          await deps.sleep(sec * 1000)
          continue
        }
        if (isApiError(error) && error.kind === 'http' && error.status === 401 && !resigned) {
          resigned = true
          await ensureAuth(true)
          continue
        }
        // 網路錯誤、逾時或 5xx：等一下重試同一頁一次
        const transient = isApiError(error) && (error.kind === 'network' || error.kind === 'timeout' || (error.kind === 'http' && (error.status ?? 0) >= 500))
        if (transient && !transientRetried) {
          transientRetried = true
          await deps.sleep(TRANSIENT_RETRY_MS)
          continue
        }
        throw error
      }
    }
  }

  const finish = (stopReason: ExportStopReason, complete: boolean, cursorMode: boolean, error: unknown = null): EvidenceCollection => ({
    items,
    totalItems,
    complete,
    stopReason,
    error,
    cursorMode,
    requests,
    signatures,
  })

  let cursorMode = true
  try {
    const base = { pageSize: deps.pageSize, onChainStatus: deps.onChainStatus }
    let pages = 0
    let page = await request({ ...base, cursor: '' })
    pages += 1
    add(page.data)
    totalItems = page.pagination.totalItems
    deps.onProgress?.({ fetched: items.length, totalItems })

    if (page.nextCursor === undefined) {
      // 舊版 Gateway：忽略 cursor、回傳第 1 頁。改以頁碼繼續；總數在途中變動時無法保證沒有漏掉
      cursorMode = false
      let totalPages = page.pagination.totalPages
      let totalChanged = false
      for (let n = 2; n <= totalPages; n++) {
        if (pages >= maxPages) return finish('page-cap', false, cursorMode)
        page = await request({ ...base, page: n })
        pages += 1
        add(page.data)
        if (page.pagination.totalItems !== totalItems) totalChanged = true
        totalItems = page.pagination.totalItems
        totalPages = page.pagination.totalPages
        deps.onProgress?.({ fetched: items.length, totalItems })
      }
      return finish('done', !totalChanged && items.length === totalItems, cursorMode)
    }

    while (page.nextCursor !== null) {
      if (pages >= maxPages) return finish('page-cap', false, cursorMode)
      page = await request({ ...base, cursor: page.nextCursor as string })
      pages += 1
      add(page.data)
      totalItems = page.pagination.totalItems
      deps.onProgress?.({ fetched: items.length, totalItems })
      if (page.nextCursor === undefined) {
        // 游標分頁中途回應格式改變（例如 Gateway 在匯出途中換成舊版）：無法確定是否完整
        return finish('error', false, cursorMode, new Error(t("Gateway 的分頁回應在匯出途中改變")))
      }
    }
    return finish('done', true, cursorMode)
  } catch (error) {
    if (error instanceof SignStop) return finish('sign-rejected', false, cursorMode, error.original)
    if (error instanceof AccountChanged) return finish('account-changed', false, cursorMode, error)
    return finish('error', false, cursorMode, error)
  }
}

/** 下載檔名：settle402-evidence-{地址前 10 字}-{時間}{-partial}.json */
export function evidenceExportFilename(provider: string, exportedAt: Date, complete: boolean): string {
  const stamp = exportedAt.toISOString().slice(0, 19).replace(/[:T]/g, '-')
  return `settle402-evidence-${provider.slice(0, 10)}-${stamp}${complete ? '' : '-partial'}.json`
}
