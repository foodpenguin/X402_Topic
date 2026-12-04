import { t } from '@/libs/i18n'
import { agentSessionStore, AgentServiceError, describeAgentServiceError, type AgentSessionStore } from '@/libs/agent-service'
import { browserStorage, type StorageLike } from '@/libs/browser-storage'
import { isIos, isStandalone, type PushEnv } from '@/libs/push'

/**
 * 待簽付款的代理服務 API：型別、解析、客戶端、錯誤說明、
 * 裝置識別與「核准後自動登出 Privy」的偏好。純函式與一個很薄的 fetch 客戶端，不含 React，可直接以 node 測試。
 *
 * 對應的伺服器端是 Backend/agent-service/src/console/approvals.js（只讀，不改）。這個檔案不處理任何私鑰，也不簽任何東西；
 * 簽名與流程在 libs/agent-approval-flow.ts，錢包與頁面的接線在 libs/hooks/useAgentApprovals.ts。
 *
 * 規則：
 *   - 認證同 libs/agent-service.ts：Bearer 權杖（只在記憶體），不用 cookie；401 清掉登入狀態。
 *   - 伺服器回的金額一律是數字字串（USDC 最小單位），本檔不經過浮點數。
 *   - 錯誤回應 `{ error, error_description, ...extra }`：extra（retry_after_seconds、previous／current…）保留在
 *     ApprovalApiError.details，由 describeApprovalError 依錯誤碼對應到可翻譯的句子，不直接顯示伺服器的中文說明。
 *   - `reason`、`endpointUrl` 是不可信的外部文字：型別上就標成 untrusted，只能當資料顯示。
 */

// ── 常數 ────────────────────────────────────────────────────────────────────

/** 每次呼叫的逾時：reprobe、typed-data、deliver 會在伺服器端探測供應商，比一般請求久 */
export const APPROVALS_REQUEST_TIMEOUT_MS = 30_000
/** 本機偏好與裝置識別的 localStorage 鍵 */
export const DEVICE_ID_KEY = 'settle402:agent-device-id'
export const AUTO_LOGOUT_KEY = 'settle402:agent-approval-auto-logout'
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const DEVICE_ID_LENGTH = 32
const DECIMAL_RE = /^\d{1,78}$/
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

export const APPROVAL_STATUSES = [
  'PENDING',
  'DEVICE_LOCKED',
  'PREPARED',
  'CREDENTIAL_ISSUED',
  'EXECUTING',
  'DONE',
  'FAILED',
  'UNKNOWN',
  'EXPIRED',
  'REJECTED',
] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]
/** 不會再改變的狀態 */
export const TERMINAL_STATUSES: readonly ApprovalStatus[] = ['DONE', 'FAILED', 'UNKNOWN', 'EXPIRED', 'REJECTED']
export const isTerminalStatus = (status: ApprovalStatus): boolean => TERMINAL_STATUSES.includes(status)
/** 還能由擁有者處理（核准或拒絕）的狀態 */
export const isOpenStatus = (status: ApprovalStatus): boolean => !isTerminalStatus(status)

/**
 * 這個請求有沒有可下載的證據包：只有 settle402（有 Vault 憑證）而且已經有憑證編號、流程已結束（完成、失敗、結果不明）。
 * exact 是錢包直接付款，沒有憑證，也沒有證據包。
 */
export const hasEvidenceBundle = (view: Pick<ApprovalView, 'kind' | 'status' | 'macaroonId'>): boolean =>
  view.kind === 'settle402' && view.macaroonId !== null && (view.status === 'DONE' || view.status === 'FAILED' || view.status === 'UNKNOWN')

// ── 型別 ────────────────────────────────────────────────────────────────────

export type ApprovalKind = 'settle402' | 'exact'

export interface ApprovalLock {
  deviceId: string
  expiresAtMs: number | null
  expired: boolean
  /** 只有請求時帶了 deviceId 才有值 */
  heldByThisDevice: boolean | null
}

export interface ApprovalResultMeta {
  httpStatus: number | null
  ok: boolean | null
  /** settle402：累計用量與票根序號 */
  spent: string | null
  seq: string | null
  macaroonId: string | null
  /** exact：交易與付款資料 */
  transaction: string | null
  payTo: string | null
  amount: string | null
  payer: string | null
}

export interface ApprovalFailure {
  code: string
  /** 伺服器寫的原因（中文單一語言、可能含外部內容）：只當附註顯示 */
  reason: string | null
}

export interface ApprovalView {
  id: string
  kind: ApprovalKind
  status: ApprovalStatus
  clientId: string
  /** settle402：供應商地址；exact 沒有 */
  provider: string | null
  /** 收款地址：exact 是代理服務轉述的（主控台無法獨立驗證）；settle402 就是供應商 */
  payTo: string | null
  /** 供應商在鏈上登記的端點（settle402）或 exact 的目標網址。不可信的外部文字 */
  endpointUrl: string
  endpointHost: string
  method: string
  path: string
  pricePerCall: string
  suggestedCap: string
  strict: boolean
  /** Claude 寫的理由：不可信，只能當作說明顯示 */
  reason: string | null
  createdAtMs: number
  expiresAtMs: number
  /** 伺服器算的剩餘秒數（取得當下） */
  secondsLeft: number
  lock: ApprovalLock | null
  macaroonId: string | null
  macaroonIdHash: string | null
  previousMacaroonIds: string[]
  sessionKeyAddress: string | null
  exact: { payTo: string; amount: string; validBefore: string } | null
  failure: ApprovalFailure | null
  result: ApprovalResultMeta | null
  resultAvailable: boolean
  completedAtMs: number | null
  /** 這份檢視取得的時間（本機毫秒）；倒數用 fetchedAtMs + secondsLeft 推算，不依賴電腦時鐘與伺服器時鐘的差 */
  fetchedAtMs: number
}

export interface ReprobeInfo {
  price: string
  previousPrice: string
  priceChanged: boolean
  /** settle402 */
  endpointChanged: boolean
  previousEndpoint: string | null
  provider: { address: string; endpointUrl: string; stake: string | null; isActive: boolean } | null
  suggestedCap: string | null
  /** exact */
  payToChanged: boolean
  previousPayTo: string | null
  payTo: string | null
}

export interface ExactTypedDataResponse {
  view: ApprovalView
  typedData: {
    domain: Record<string, unknown>
    types: Record<string, unknown>
    primaryType: string
    message: Record<string, unknown>
  }
  payTo: string
  amount: string
  validBefore: string
}

export interface RequirementsChanged {
  view: ApprovalView | null
  previous: { amount: string; payTo: string }
  current: { amount: string; payTo: string }
}

export interface DeliverBody {
  macaroonId: string
  paymentPayload: unknown
  grant: { grant: { macaroonId: string; sessionKey: string; expiresAt: string }; signature: string }
  expiresAt?: number
  maxCap?: string
}

// ── 錯誤 ────────────────────────────────────────────────────────────────────

/**
 * 代理服務的錯誤回應。繼承 AgentServiceError，所以既有的 describeAgentServiceError 與 `kind` 判斷照常適用；
 * 另保留回應本文的附加欄位（retry_after_seconds、previous／current、expected／actual…）。
 */
export class ApprovalApiError extends AgentServiceError {
  readonly details: Record<string, unknown>
  constructor(init: { kind: AgentServiceError['kind']; status?: number; code?: string; retryAfterSeconds?: number; message?: string; details?: Record<string, unknown> }) {
    super(init.kind, { status: init.status, code: init.code, retryAfterSeconds: init.retryAfterSeconds, message: init.message })
    this.name = 'ApprovalApiError'
    this.details = init.details ?? {}
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function invalid(what: string): ApprovalApiError {
  return new ApprovalApiError({ kind: 'invalid_response', message: `invalid response: ${what}` })
}

function reqStr(rec: Record<string, unknown>, key: string, what: string): string {
  const v = rec[key]
  if (typeof v !== 'string' || v === '') throw invalid(`${what}.${key}`)
  return v
}

function optStr(rec: Record<string, unknown>, key: string, what: string): string | null {
  const v = rec[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw invalid(`${what}.${key}`)
  return v
}

function reqAmount(rec: Record<string, unknown>, key: string, what: string): string {
  const v = rec[key]
  if (typeof v !== 'string' || !DECIMAL_RE.test(v)) throw invalid(`${what}.${key}`)
  return v
}

function optAmount(rec: Record<string, unknown>, key: string, what: string): string | null {
  const v = rec[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string' || !DECIMAL_RE.test(v)) throw invalid(`${what}.${key}`)
  return v
}

function reqBool(rec: Record<string, unknown>, key: string, what: string): boolean {
  const v = rec[key]
  if (typeof v !== 'boolean') throw invalid(`${what}.${key}`)
  return v
}

function isoMs(rec: Record<string, unknown>, key: string, what: string): number {
  const ms = Date.parse(reqStr(rec, key, what))
  if (!Number.isFinite(ms)) throw invalid(`${what}.${key}`)
  return ms
}

function optIsoMs(rec: Record<string, unknown>, key: string, what: string): number | null {
  const v = rec[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw invalid(`${what}.${key}`)
  const ms = Date.parse(v)
  if (!Number.isFinite(ms)) throw invalid(`${what}.${key}`)
  return ms
}

function optNum(rec: Record<string, unknown>, key: string): number | null {
  const v = rec[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function optBoolOrNull(rec: Record<string, unknown>, key: string): boolean | null {
  const v = rec[key]
  return typeof v === 'boolean' ? v : null
}

/** 結果摘要：伺服器的 resultMeta（settle402：http_status、ok、seq、spent、macaroon_id；exact：http_status、ok、transaction、pay_to、amount、payer） */
function parseResult(raw: unknown): ApprovalResultMeta | null {
  if (raw === undefined || raw === null) return null
  if (!isObject(raw)) throw invalid('result')
  const text = (key: string): string | null => {
    const v = raw[key]
    return typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 200) : null
  }
  return {
    httpStatus: optNum(raw, 'http_status'),
    ok: optBoolOrNull(raw, 'ok'),
    spent: text('spent'),
    seq: text('seq'),
    macaroonId: text('macaroon_id'),
    transaction: text('transaction'),
    payTo: text('pay_to'),
    amount: text('amount'),
    payer: text('payer'),
  }
}

/** 解析 `request` 檢視（consoleView）。格式不對拋 ApprovalApiError('invalid_response')，不採用不完整的資料。 */
export function parseApprovalView(raw: unknown, fetchedAtMs: number = Date.now()): ApprovalView {
  if (!isObject(raw)) throw invalid('request')
  const kind = raw.kind
  if (kind !== 'settle402' && kind !== 'exact') throw invalid('request.kind')
  const status = raw.status
  if (typeof status !== 'string' || !(APPROVAL_STATUSES as readonly string[]).includes(status)) throw invalid('request.status')

  let lock: ApprovalLock | null = null
  if (raw.lock !== undefined && raw.lock !== null) {
    if (!isObject(raw.lock)) throw invalid('request.lock')
    lock = {
      deviceId: reqStr(raw.lock, 'deviceId', 'lock'),
      expiresAtMs: optIsoMs(raw.lock, 'expiresAt', 'lock'),
      expired: reqBool(raw.lock, 'expired', 'lock'),
      heldByThisDevice: optBoolOrNull(raw.lock, 'heldByThisDevice'),
    }
  }

  let exact: ApprovalView['exact'] = null
  if (raw.exact !== undefined && raw.exact !== null) {
    if (!isObject(raw.exact)) throw invalid('request.exact')
    exact = {
      payTo: reqStr(raw.exact, 'payTo', 'exact'),
      amount: reqAmount(raw.exact, 'amount', 'exact'),
      validBefore: String(raw.exact.validBefore ?? ''),
    }
  }

  let failure: ApprovalFailure | null = null
  if (raw.failure !== undefined && raw.failure !== null) {
    if (!isObject(raw.failure)) throw invalid('request.failure')
    failure = { code: reqStr(raw.failure, 'code', 'failure').slice(0, 64), reason: optStr(raw.failure, 'reason', 'failure') }
  }

  const prev = raw.previousMacaroonIds
  if (prev !== undefined && prev !== null && !Array.isArray(prev)) throw invalid('request.previousMacaroonIds')
  const secondsLeft = optNum(raw, 'secondsLeft')
  if (secondsLeft === null || secondsLeft < 0) throw invalid('request.secondsLeft')

  const reason = optStr(raw, 'reason', 'request')
  return {
    id: reqStr(raw, 'id', 'request'),
    kind,
    status: status as ApprovalStatus,
    clientId: reqStr(raw, 'clientId', 'request').slice(0, 100),
    provider: optStr(raw, 'provider', 'request'),
    payTo: optStr(raw, 'payTo', 'request'),
    endpointUrl: reqStr(raw, 'endpointUrl', 'request'),
    endpointHost: optStr(raw, 'endpointHost', 'request') ?? '',
    method: reqStr(raw, 'method', 'request'),
    path: optStr(raw, 'path', 'request') ?? '',
    pricePerCall: reqAmount(raw, 'pricePerCall', 'request'),
    suggestedCap: reqAmount(raw, 'suggestedCap', 'request'),
    strict: reqBool(raw, 'strict', 'request'),
    reason: reason === null ? null : reason.slice(0, 400),
    createdAtMs: isoMs(raw, 'createdAt', 'request'),
    expiresAtMs: isoMs(raw, 'expiresAt', 'request'),
    secondsLeft,
    lock,
    macaroonId: optStr(raw, 'macaroonId', 'request'),
    macaroonIdHash: optStr(raw, 'macaroonIdHash', 'request'),
    previousMacaroonIds: (Array.isArray(prev) ? prev : []).filter((x): x is string => typeof x === 'string'),
    sessionKeyAddress: optStr(raw, 'sessionKeyAddress', 'request'),
    exact,
    failure,
    result: parseResult(raw.result),
    resultAvailable: raw.resultAvailable === true,
    completedAtMs: optIsoMs(raw, 'completedAt', 'request'),
    fetchedAtMs,
  }
}

export function parseApprovalList(body: unknown, fetchedAtMs: number = Date.now()): ApprovalView[] {
  if (!isObject(body) || !Array.isArray(body.requests)) throw invalid('requests')
  return body.requests.map((r) => parseApprovalView(r, fetchedAtMs))
}

/** 一頁請求：nextCursor 是下一頁的 before（沒有更多時是 null） */
export interface ApprovalPage {
  views: ApprovalView[]
  nextCursor: string | null
}

export interface ApprovalPageQuery {
  scope: 'open' | 'all'
  /** 1～100（伺服器預設 50） */
  limit?: number
  /** 上一頁的 nextCursor */
  before?: string | null
  /** 只列綁定過這張憑證（UUID）的請求 */
  macaroonId?: string
}

/** 游標是伺服器給的不透明字串；只接受 base64url 字元，避免被拿來夾帶其他查詢參數 */
const CURSOR_RE = /^[A-Za-z0-9_-]{1,200}$/

export function parseApprovalPage(body: unknown, fetchedAtMs: number = Date.now()): ApprovalPage {
  const views = parseApprovalList(body, fetchedAtMs)
  const raw = isObject(body) ? body.nextCursor : null
  return { views, nextCursor: typeof raw === 'string' && CURSOR_RE.test(raw) ? raw : null }
}

/** 一頁請求的查詢字串；不合法的參數直接拋錯，不送出 */
export function approvalPageQuery(q: ApprovalPageQuery): string {
  const params = new URLSearchParams({ scope: q.scope === 'all' ? 'all' : 'open' })
  if (q.limit !== undefined) {
    if (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > 100) throw new Error('limit invalid')
    params.set('limit', String(q.limit))
  }
  if (q.before) {
    if (!CURSOR_RE.test(q.before)) throw new Error('cursor invalid')
    params.set('before', q.before)
  }
  if (q.macaroonId !== undefined) {
    if (!UUID_RE.test(q.macaroonId)) throw new Error('macaroonId invalid')
    params.set('macaroonId', q.macaroonId)
  }
  return params.toString()
}

function parseSingle(body: unknown, fetchedAtMs: number): ApprovalView {
  if (!isObject(body)) throw invalid('response')
  return parseApprovalView(body.request, fetchedAtMs)
}

export function parseReprobe(body: unknown, fetchedAtMs: number = Date.now()): { view: ApprovalView; probe: ReprobeInfo } {
  if (!isObject(body)) throw invalid('reprobe')
  const view = parseApprovalView(body.request, fetchedAtMs)
  const p = body.probe
  if (!isObject(p)) throw invalid('reprobe.probe')
  let provider: ReprobeInfo['provider'] = null
  if (isObject(p.provider)) {
    provider = {
      address: reqStr(p.provider, 'address', 'probe.provider'),
      endpointUrl: reqStr(p.provider, 'endpointUrl', 'probe.provider'),
      stake: optAmount(p.provider, 'stake', 'probe.provider'),
      isActive: p.provider.isActive === true,
    }
  }
  return {
    view,
    probe: {
      price: reqAmount(p, 'price', 'probe'),
      previousPrice: reqAmount(p, 'previousPrice', 'probe'),
      priceChanged: p.priceChanged === true,
      endpointChanged: p.endpointChanged === true,
      previousEndpoint: optStr(p, 'previousEndpoint', 'probe'),
      provider,
      suggestedCap: optAmount(p, 'suggestedCap', 'probe'),
      payToChanged: p.payToChanged === true,
      previousPayTo: optStr(p, 'previousPayTo', 'probe'),
      payTo: optStr(p, 'payTo', 'probe'),
    },
  }
}

export function parseExactTypedData(body: unknown, fetchedAtMs: number = Date.now()): ExactTypedDataResponse {
  if (!isObject(body)) throw invalid('typed-data')
  const td = body.typedData
  if (!isObject(td) || !isObject(td.domain) || !isObject(td.types) || !isObject(td.message) || typeof td.primaryType !== 'string') throw invalid('typed-data.typedData')
  return {
    view: parseApprovalView(body.request, fetchedAtMs),
    typedData: { domain: td.domain, types: td.types, primaryType: td.primaryType, message: td.message },
    payTo: reqStr(body, 'payTo', 'typed-data'),
    amount: reqAmount(body, 'amount', 'typed-data'),
    validBefore: String(body.validBefore ?? ''),
  }
}

/** 409 requirements_changed 的回應本文：新舊條件與已更新的請求 */
export function parseRequirementsChanged(details: Record<string, unknown>, fetchedAtMs: number = Date.now()): RequirementsChanged | null {
  const pair = (raw: unknown): { amount: string; payTo: string } | null => {
    if (!isObject(raw)) return null
    const amount = raw.amount
    const payTo = raw.payTo
    if (typeof amount !== 'string' || !DECIMAL_RE.test(amount) || typeof payTo !== 'string' || payTo === '') return null
    return { amount, payTo }
  }
  const previous = pair(details.previous)
  const current = pair(details.current)
  if (!previous || !current) return null
  let view: ApprovalView | null = null
  try {
    view = isObject(details.request) ? parseApprovalView(details.request, fetchedAtMs) : null
  } catch {
    view = null
  }
  return { view, previous, current }
}

// ── 錯誤說明 ────────────────────────────────────────────────────────────────

function detailText(details: Record<string, unknown> | undefined, key: string): string {
  const v = details?.[key]
  return typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 40) : '?'
}

/** 附加欄位有沒有值（請求的 failure.code 沒有附加欄位，這時用不帶數字的句子，不要顯示「?」） */
const hasDetail = (details: Record<string, unknown> | undefined, key: string): boolean => detailText(details, key) !== '?'

/**
 * 代理服務回的錯誤碼（error 欄位，或請求的 failure.code）對應到可翻譯的句子。
 * 涵蓋 Backend/agent-service 的 ServiceError 與 AgentError，libs/__tests__/agent-approvals.test.mjs 會掃描伺服器原始碼，
 * 新增的錯誤碼沒有出現在這裡就會失敗。查不到的碼顯示通用句與碼本身。
 */
export function describeApprovalCode(code: string, details?: Record<string, unknown>): string {
  switch (code) {
    case 'locked_by_other_device':
      return t("另一台裝置正在處理這個請求。請在那台完成，或約 5 分鐘後再試。")
    case 'previous_credential_not_cancelled':
      return hasDetail(details, 'retry_after_seconds')
        ? t("前一張憑證還沒取消，請 {0} 秒後再試。", detailText(details, 'retry_after_seconds'))
        : t("前一張憑證還沒取消，請稍後再試。")
    case 'previous_credential_issued':
      return t("前一台裝置已簽發憑證，請在那台交付，或等它到期。")
    case 'gateway_unavailable':
      return t("暫時無法向 Gateway 確認前一張憑證，請稍後再試。")
    case 'device_mismatch':
      return t("這個請求不是由這個瀏覽器鎖定的，請重新開始。")
    case 'invalid_state':
      return hasDetail(details, 'status') ? t("請求目前的狀態（{0}）不允許這個操作，請重新整理。", detailText(details, 'status')) : t("請求目前的狀態不允許這個操作，請重新整理。")
    case 'not_found':
      return t("找不到這個請求：可能已被清除，或不屬於目前的帳戶。")
    case 'macaroon_in_use':
    case 'macaroon_already_set':
    case 'macaroon_mismatch':
      return t("這個請求已綁定另一張憑證。請拒絕它，讓 Claude 重新發起。")
    case 'conflict':
      return t("請求同時被修改，請重新整理後再試。")
    case 'family_revoked':
      return t("提出請求的 Claude 連線已被撤銷，請求已取消。")
    case 'price_changed':
      return hasDetail(details, 'expected') && hasDetail(details, 'actual')
        ? t("核准後價格改變（{0} → {1}），沒有送出。憑證仍鎖定到期限。", detailText(details, 'expected'), detailText(details, 'actual'))
        : t("核准後價格改變，沒有送出。憑證仍鎖定到期限。")
    case 'price_above_policy':
    case 'PRICE_ABOVE_POLICY':
      return t("價格超過代理服務設定的上限，沒有送出。")
    case 'PRICE_ABOVE_LIMIT':
      return t("價格超過這次呼叫指定的上限，沒有送出。")
    case 'endpoint_changed':
      return t("核准後供應商的端點改變，沒有送出。憑證仍鎖定到期限。")
    case 'credential_cap_invalid':
      return t("憑證的圈存上限不符合這個請求。")
    case 'credential_invalid':
    case 'CREDENTIAL_INVALID':
    case 'CREDENTIAL_MISMATCH':
      return t("憑證檢查不符，沒有採用。")
    case 'SESSION_KEY_INVALID':
      return t("會話授權檢查不符，沒有採用。")
    case 'SESSION_EXISTS':
      return t("這張憑證已被採用，不能重複交付。")
    case 'BAD_REQUEST':
    case 'BAD_INPUT':
      return t("請求格式不被接受。")
    case 'session_key_unavailable':
      return t("找不到這個請求的會話金鑰，請求失敗。")
    case 'temporarily_unavailable':
      return t("暫時無法完成，請求仍保留，可以重試。")
    case 'mandate_evidence_unavailable':
      return t("暫時取不到這張委託憑證的委託資料，請稍後再試。")
    case 'mandate_evidence_mismatch':
      return t("Gateway 回傳的委託與這張憑證綁定的不同，證據沒有輸出。")
    case 'requirements_changed':
      return t("核准後付款條件改變，請確認新條件再簽名。")
    case 'authorization_mismatch':
      return t("簽名的授權不是代理服務發出的那一份，沒有送出。")
    case 'EXACT_ONLY':
      return t("這個服務只接受 exact 付款（沒有爭議與 Exit 保障）。")
    case 'NO_ACCEPTABLE_PAYMENT':
      return t("這個服務不接受這個部署的 USDC。")
    case 'UNEXPECTED_RESPONSE':
      return t("服務沒有回應付款條件，沒有送出。")
    case 'PROVIDER_NOT_ACTIVE':
      return t("這個位址不是啟用中的供應商。")
    case 'PROVIDER_STAKE_TOO_LOW':
      return t("供應商的質押低於下限。")
    case 'PROVIDER_ENDPOINT_INVALID':
      return t("供應商登記的端點不是有效的網址。")
    case 'PROVIDER_NOT_FOUND':
      return t("Gateway 沒有這個供應商的註冊紀錄。")
    case 'GATEWAY_UNAVAILABLE':
      return t("暫時無法連上 Gateway，請稍後再試。")
    case 'GATEWAY_RATE_LIMITED':
      return t("Gateway 暫時限制讀取，請約一分鐘後再試。")
    case 'GATEWAY_ERROR':
      return t("Gateway 回應異常，請稍後再試。")
    case 'rate_limited':
    case 'too_many_requests':
      return hasDetail(details, 'retry_after_seconds')
        ? t("請求太頻繁，請 {0} 秒後再試。", detailText(details, 'retry_after_seconds'))
        : t("請求太頻繁，請稍後再試。")
    case 'unknown_in_flight':
    case 'unknown_after_send':
    case 'unknown_after_restart':
      return t("結果不明：請求可能已送到供應商。不會自動重送，憑證已停用。")
    case 'restart_before_send':
      return t("代理服務在送出前重新啟動，沒有送出。")
    case 'orphaned_before_send':
      return t("代理服務無法完成這個請求，沒有送出。")
    case 'charged_result_lost':
      return t("供應商很可能已收費，但結果沒保存。請不要直接重試。")
    case 'unknown_result_lost':
      return t("結果不明：請求可能已送到供應商，不會自動重送。")
    case 'invalid_receipt':
      return t("供應商已計費但票根無效。憑證已停用，請不要直接重試。")
    case 'payment_pending_or_unknown':
      return t("付款可能已送出但沒拿到內容。請先查交易，不要再付一次。")
    case 'exact_not_sent':
      return t("付款在送出前就失敗，沒有付款。可以請 Claude 重新發起。")
    case 'provider_rejected':
      return t("供應商拒絕了這次付款，沒有計入用量。")
    case 'price_above_limit':
      return t("價格超過這次呼叫設定的上限，沒有簽發憑證。")
    case 'call_failed':
      return t("呼叫供應商失敗。")
    case 'expired':
      return t("這個請求已過期。")
    case 'rejected':
      return t("這個請求已被拒絕。")
    default:
      return t("代理服務回報了錯誤（{0}）。", code.slice(0, 64))
  }
}

/** 任何被拋出的錯誤 → 使用者看得到的句子。代理服務的錯誤碼優先，其餘（連線、登入、HTTP 狀態）交給 describeAgentServiceError。 */
export function describeApprovalError(error: unknown): string {
  if (error instanceof ApprovalApiError && error.kind === 'http' && error.code) {
    // 401 已由 AgentServiceError('unauthorized') 處理，不會走到這裡
    const details = { ...error.details }
    if (error.retryAfterSeconds && details.retry_after_seconds === undefined) details.retry_after_seconds = error.retryAfterSeconds
    return describeApprovalCode(error.code, details)
  }
  return describeAgentServiceError(error)
}

/** 這個錯誤重試一次可能就會成功（暫時性）：連線、逾時、5xx、限流、temporarily_unavailable */
export function isTransientApprovalError(error: unknown): boolean {
  if (!(error instanceof AgentServiceError)) return false
  if (error.kind === 'network' || error.kind === 'timeout') return true
  if (error.kind !== 'http') return false
  if (error.code === 'temporarily_unavailable' || error.code === 'rate_limited' || error.code === 'too_many_requests' || error.code === 'gateway_unavailable') return true
  return error.status === 429 || (error.status ?? 0) >= 500
}

// ── 客戶端 ──────────────────────────────────────────────────────────────────

/** 流程（libs/agent-approval-flow.ts）需要的代理服務介面；測試以假的實作取代 */
export interface ApprovalsApi {
  list(scope?: 'open' | 'all'): Promise<ApprovalView[]>
  /** 分頁或依憑證查詢（支付憑證頁用） */
  page(query: ApprovalPageQuery): Promise<ApprovalPage>
  get(id: string, deviceId?: string): Promise<ApprovalView>
  lock(id: string, deviceId: string): Promise<ApprovalView>
  reprobe(id: string, deviceId: string): Promise<{ view: ApprovalView; probe: ReprobeInfo }>
  markPrepared(id: string, deviceId: string, macaroonId: string): Promise<ApprovalView>
  issueSessionKey(id: string, deviceId: string, macaroonId: string): Promise<{ sessionKeyAddress: string; macaroonIdHash: string }>
  deliver(id: string, deviceId: string, body: DeliverBody): Promise<ApprovalView>
  exactTypedData(id: string, deviceId: string): Promise<ExactTypedDataResponse>
  exactSubmit(id: string, deviceId: string, body: { authorization: Record<string, string>; signature: string }): Promise<ApprovalView>
  reject(id: string): Promise<{ view: ApprovalView | null; warning: string | null }>
}

export interface ApprovalsClientOptions {
  /** 代理服務的 origin（appConfig.agentServiceUrl） */
  baseUrl: string
  store?: AgentSessionStore
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

/** 權杖到期前這麼久就視為失效，避免送出去才 401（與 libs/agent-service.ts 相同） */
const EXPIRY_MARGIN_MS = 5_000

export function createApprovalsClient(opts: ApprovalsClientOptions): ApprovalsApi {
  const store = opts.store ?? agentSessionStore
  const doFetch = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const timeoutMs = opts.timeoutMs ?? APPROVALS_REQUEST_TIMEOUT_MS
  const now = opts.now ?? Date.now
  const base = opts.baseUrl.replace(/\/+$/, '')

  async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const session = store.get()
    if (!session || session.expiresAtMs - EXPIRY_MARGIN_MS <= now()) {
      store.clear()
      throw new ApprovalApiError({ kind: 'unauthorized' })
    }
    const token = session.token
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      })
    } catch (error) {
      throw new ApprovalApiError({ kind: controller.signal.aborted ? 'timeout' : 'network', message: error instanceof Error ? error.message : undefined })
    } finally {
      clearTimeout(timer)
    }
    let json: unknown = null
    try {
      json = await response.json()
    } catch {
      json = null
    }
    if (response.status === 401) {
      store.clear(token)
      throw new ApprovalApiError({ kind: 'unauthorized', status: 401 })
    }
    if (!response.ok) {
      const rec = isObject(json) ? json : {}
      const code = typeof rec.error === 'string' ? rec.error.slice(0, 64) : undefined
      const retry = Number(response.headers.get('retry-after'))
      const { error: _error, error_description: _description, ...details } = rec
      throw new ApprovalApiError({
        kind: 'http',
        status: response.status,
        code,
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : undefined,
        details,
      })
    }
    return json
  }

  const idPath = (id: string, tail = ''): string => {
    if (!REQUEST_ID_RE.test(id)) throw new ApprovalApiError({ kind: 'http', status: 404, code: 'not_found' })
    return `/console/approvals/${encodeURIComponent(id)}${tail}`
  }
  const device = (deviceId: string): string => {
    if (!DEVICE_ID_RE.test(deviceId)) throw new Error('deviceId invalid')
    return deviceId
  }

  return {
    async list(scope = 'open') {
      const at = now()
      return parseApprovalList(await request('GET', `/console/approvals?scope=${scope === 'all' ? 'all' : 'open'}`), at)
    },
    async page(query) {
      const qs = approvalPageQuery(query)
      const at = now()
      return parseApprovalPage(await request('GET', `/console/approvals?${qs}`), at)
    },
    async get(id, deviceId) {
      const query = deviceId === undefined ? '' : `?deviceId=${encodeURIComponent(device(deviceId))}`
      const at = now()
      return parseSingle(await request('GET', idPath(id) + query), at)
    },
    async lock(id, deviceId) {
      const at = now()
      return parseSingle(await request('POST', idPath(id, '/lock'), { deviceId: device(deviceId) }), at)
    },
    async reprobe(id, deviceId) {
      const at = now()
      return parseReprobe(await request('POST', idPath(id, '/reprobe'), { deviceId: device(deviceId) }), at)
    },
    async markPrepared(id, deviceId, macaroonId) {
      const at = now()
      return parseSingle(await request('POST', idPath(id, '/prepared'), { deviceId: device(deviceId), macaroonId }), at)
    },
    async issueSessionKey(id, deviceId, macaroonId) {
      const body = await request('POST', idPath(id, '/session-key'), { deviceId: device(deviceId), macaroonId })
      if (!isObject(body)) throw invalid('session-key')
      return { sessionKeyAddress: reqStr(body, 'sessionKeyAddress', 'session-key'), macaroonIdHash: reqStr(body, 'macaroonIdHash', 'session-key') }
    },
    async deliver(id, deviceId, body) {
      const at = now()
      return parseSingle(await request('POST', idPath(id, '/deliver'), { deviceId: device(deviceId), ...body }), at)
    },
    async exactTypedData(id, deviceId) {
      const at = now()
      // 409 requirements_changed 的新舊條件由呼叫端用 parseRequirementsChanged(error.details) 讀取
      return parseExactTypedData(await request('POST', idPath(id, '/exact/typed-data'), { deviceId: device(deviceId) }), at)
    },
    async exactSubmit(id, deviceId, body) {
      const at = now()
      return parseSingle(await request('POST', idPath(id, '/exact/submit'), { deviceId: device(deviceId), ...body }), at)
    },
    async reject(id) {
      const at = now()
      const out = await request('POST', idPath(id, '/reject'), {})
      let view: ApprovalView | null = null
      if (isObject(out) && out.request !== undefined) {
        try {
          view = parseApprovalView(out.request, at)
        } catch {
          view = null
        }
      }
      const warning = isObject(out) && typeof out.warning === 'string' ? out.warning.slice(0, 300) : null
      return { view, warning }
    },
  }
}

// ── 裝置識別（每個瀏覽器一個，只用來仲裁鎖定）────────────────────────────────

export const isValidDeviceId = (value: unknown): value is string => typeof value === 'string' && DEVICE_ID_RE.test(value)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** 以密碼學亂數產生 32 字元的 deviceId（字母與數字；拒絕取樣避免偏差） */
export function generateDeviceId(random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  let out = ''
  while (out.length < DEVICE_ID_LENGTH) {
    const bytes = random(new Uint8Array(DEVICE_ID_LENGTH))
    for (const b of Array.from(bytes)) {
      if (b < 248 && out.length < DEVICE_ID_LENGTH) out += ALPHABET[b % ALPHABET.length]
    }
  }
  return out
}

/** localStorage 不能用時，這個頁面載入期間用同一個（重新整理後會換；只影響鎖定的仲裁，不影響資金） */
let memoryDeviceId: string | null = null

/** 讀出這個瀏覽器的 deviceId；沒有（或內容不合規格）就產生一個並保存。讀寫都包 try/catch。 */
export function readOrCreateDeviceId(storage: StorageLike | null = browserStorage(), random?: (bytes: Uint8Array) => Uint8Array): string {
  try {
    const stored = storage?.getItem(DEVICE_ID_KEY)
    if (isValidDeviceId(stored)) return stored
  } catch {
    // 讀不到就產生新的
  }
  const fresh = memoryDeviceId ?? generateDeviceId(random)
  memoryDeviceId = fresh
  try {
    storage?.setItem(DEVICE_ID_KEY, fresh)
  } catch {
    // 寫不進去：本次頁面載入內沿用 memoryDeviceId
  }
  return fresh
}

/** 測試用：清掉記憶體裡的備援 deviceId */
export function resetMemoryDeviceIdForTests(): void {
  memoryDeviceId = null
}

// ── 偏好：核准後自動登出 Privy ──────────────────────────────────────────────

/**
 * 沒有存過偏好時的預設值（登出會清掉 Privy 的 15 分鐘免再驗證狀態）。
 * - 手機上從主畫面開啟的 App（standalone，且是 iOS 或主要指標為觸控）：預設**關閉**。要防的是同一個瀏覽器裡
 *   能操作畫面的自動化程式（例如電腦上的瀏覽器代理），手機的主畫面 App 裡沒有這類程式；而每次核准後都登出，
 *   下一筆就要重新收 Email 驗證碼登入（2026-12-03 手機實測：體驗太差）。
 * - 其他（電腦的瀏覽器、手機的瀏覽器分頁、判斷不了）：預設開啟。
 */
export function autoLogoutDefault(env?: PushEnv): boolean {
  try {
    if (!isStandalone(env)) return true
    if (isIos(env)) return false
    const win = env && 'window' in env ? env.window : (globalThis as { window?: PushEnv['window'] }).window
    return !win?.matchMedia?.('(pointer: coarse)').matches
  } catch {
    return true
  }
}

/** 存成 '1' 是開啟、'0' 是關閉；沒有存過、內容不認得或儲存空間壞掉時用 fallback（預設 autoLogoutDefault()）。 */
export function readAutoLogout(storage: StorageLike | null = browserStorage(), fallback: boolean = autoLogoutDefault()): boolean {
  try {
    const value = storage?.getItem(AUTO_LOGOUT_KEY)
    if (value === '1') return true
    if (value === '0') return false
    return fallback
  } catch {
    return fallback
  }
}

export function writeAutoLogout(value: boolean, storage: StorageLike | null = browserStorage()): boolean {
  try {
    if (!storage) return false
    storage.setItem(AUTO_LOGOUT_KEY, value ? '1' : '0')
    return true
  } catch {
    return false
  }
}

export { UUID_RE }
