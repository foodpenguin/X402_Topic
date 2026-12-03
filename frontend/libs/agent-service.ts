import { getAddress, isAddress } from 'viem'
import { parseAllowlistEntries, parseAllowlistEntry, type AllowlistEntry, type AllowlistKind } from '@/libs/agent-allowlist'
import type { PrepareMandateRequest, PreparedMandate, ServiceMandate, ServiceMandateStatus } from '@/libs/agent-mandates'
import type { MandateFields } from '@/libs/mandate'
import { t } from '@/libs/i18n'

/**
 * 代管的代理服務（Backend/agent-service）的連線模組（AGENT_APPROVAL_PLAN_2026-12 第 6.1、6.2、7 節）。
 * 純函式與一個很薄的 fetch 客戶端，不含 React，可直接以 node 測試；React 的接線在 libs/hooks/useAgentService.ts。
 *
 * 登入是 SIWE（EIP-4361）：向代理服務取一次性 nonce → 在瀏覽器組出訊息 → 以目前連線的錢包 personal_sign →
 * 代理服務在伺服器端驗證並回一個 Bearer 權杖。規則：
 *   - 訊息格式與 Backend/agent-service/src/siwe/message.js 的 buildSiweMessage 逐字相同（EIP-55 位址、LF 換行、
 *     Expiration Time 必填且距 Issued At 不超過 1 小時）；libs/__tests__/agent-service.test.mjs 以那邊的 parseSiweMessage 對拍。
 *   - 訊息的 domain 與 uri 以「這個網站自己的 origin」為準：代理服務回傳的值只用來核對，不一致就不簽，
 *     避免被誘導簽下另一個網站的登入訊息。chainId 同理，必須等於 NEXT_PUBLIC_CHAIN_ID。
 *   - 權杖只存在記憶體（AgentSessionStore）：不用 cookie、不用 localStorage／sessionStorage，重新整理頁面後要重新登入。
 *   - 只支援 EOA（D12）：簽名必須是 65 位元組；EOA 的確認由呼叫端（useWalletSession）負責。
 * 之後的請求帶 `Authorization: Bearer`；回 401 時清掉權杖，回到登入狀態。
 *
 * 這個模組不處理任何私鑰，也不簽任何付款相關的內容。
 */

// ── 常數 ────────────────────────────────────────────────────────────────────

/** 簽名時錢包會顯示的說明（固定英文：錢包的字型與語言支援不一，內容也是簽名的一部分，不隨介面語言改變） */
export const SIWE_STATEMENT = 'Sign in to the Settle402 agent service. This signature does not authorize any payment.'
/** 訊息有效期：預設 10 分鐘（代理服務的 nonce 與訊息年齡上限都是 10 分鐘） */
export const SIWE_VALIDITY_MS = 10 * 60_000
/** 代理服務允許的 Expiration Time 距 Issued At 上限 */
export const SIWE_MAX_VALIDITY_MS = 60 * 60_000
const NONCE_RE = /^[a-zA-Z0-9]{8,}$/
/** OAuth 授權請求與客戶端的 id（base64url 或 UUID，長度上限 100） */
export const SERVICE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_TIMEOUT_MS = 10_000
/** 權杖到期前這麼久就視為失效，避免送出去才 401 */
const EXPIRY_MARGIN_MS = 5_000

// ── 錯誤 ────────────────────────────────────────────────────────────────────

export type AgentServiceErrorKind =
  | 'disabled'
  | 'network'
  | 'timeout'
  | 'http'
  | 'unauthorized'
  | 'invalid_response'
  | 'siwe_mismatch'
  | 'redirect_blocked'

export class AgentServiceError extends Error {
  readonly kind: AgentServiceErrorKind
  readonly status?: number
  /** 代理服務回傳的機器可讀錯誤碼（error 欄位）；本機檢查失敗時是下面各處指定的碼 */
  readonly code?: string
  readonly retryAfterSeconds?: number
  constructor(kind: AgentServiceErrorKind, init: { status?: number; code?: string; retryAfterSeconds?: number; message?: string } = {}) {
    super(init.message ?? `${kind}${init.code ? `:${init.code}` : ''}`)
    this.name = 'AgentServiceError'
    this.kind = kind
    this.status = init.status
    this.code = init.code
    this.retryAfterSeconds = init.retryAfterSeconds
  }
}

/** 使用者看得到的說明。代理服務回的 error_description 是中文單一語言，這裡一律以錯誤碼對應到可翻譯的句子。 */
export function describeAgentServiceError(error: unknown): string {
  if (!(error instanceof AgentServiceError)) return error instanceof Error && error.message ? error.message.slice(0, 200) : t("發生未預期的錯誤")
  switch (error.kind) {
    case 'disabled':
      return t("代理服務未啟用。")
    case 'network':
      return t("連不上代理服務。請確認網路連線，以及代理服務是否在線上。")
    case 'timeout':
      return t("代理服務沒有在時限內回應。")
    case 'unauthorized':
      return t("登入已失效，請重新登入。")
    case 'invalid_response':
      return t("代理服務回傳的內容格式不對。")
    case 'redirect_blocked':
      if (error.code === 'before_consent') return t("這個授權請求要交給的轉址不在允許範圍（只允許 claude.ai 與本機的 localhost）。沒有送出同意或拒絕，請求也沒有被消耗。")
      return t("代理服務回傳的轉址不在允許範圍（只允許 claude.ai 與本機的 localhost），已停止，沒有前往。")
    case 'siwe_mismatch':
      return t("代理服務給的登入設定與這個網站不符（網址或鏈不同），沒有簽名。請聯絡營運方檢查代理服務的 CONSOLE_ORIGIN 與 CHAIN_ID。")
    default:
      break
  }
  const code = error.code ?? ''
  if (error.status === 429 || code === 'too_many_requests') {
    return error.retryAfterSeconds ? t("請求太頻繁，請在 {0} 秒後再試。", error.retryAfterSeconds) : t("請求太頻繁，請稍後再試。")
  }
  switch (code) {
    case 'unauthorized':
      return t("登入已失效，請重新登入。")
    case 'not_found':
      return t("找不到這筆資料：可能已使用、已過期，或不屬於目前登入的帳戶。")
    case 'invalid_nonce':
      return t("登入用的一次性碼已失效，請再試一次。")
    case 'domain_mismatch':
    case 'uri_mismatch':
      return t("登入訊息的網址與代理服務設定的主控台不符。")
    case 'chain_mismatch':
      return t("登入訊息的鏈與代理服務設定的不同。")
    case 'not_yet_valid':
    case 'message_too_old':
    case 'expired':
      return t("代理服務不接受登入訊息的時間。請確認這台電腦的時鐘正確後再試一次。")
    case 'invalid_signature':
    case 'signer_mismatch':
      return t("簽名驗證失敗。目前只支援一般錢包（EOA），不支援合約錢包。")
    case 'invalid_message':
    case 'invalid_version':
      return t("代理服務不接受這份登入訊息的格式。")
    case 'invalid_request':
      return t("輸入的內容格式不對。")
    case 'invalid_mandate':
      return t("委託的金額或時間不合法。")
    case 'too_many_prepared':
      return t("已經有 3 份還沒登記的委託，先登記或丟棄其中一份。")
    case 'allowlist_full':
      return t("白名單已滿（最多 200 筆），請先刪除不用的項目。")
    case 'misdirected_request':
      return t("代理服務拒絕了這個請求的主機名稱（Host），請聯絡營運方。")
    default:
      break
  }
  if ((error.status ?? 0) >= 500) return t("代理服務發生錯誤（HTTP {0}）。", error.status ?? 500)
  return t("代理服務拒絕了這個請求（{0}）。", code || String(error.status ?? ''))
}

// ── 位址與時間的小工具 ───────────────────────────────────────────────────────

export const sameAddress = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase()

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function invalid(what: string): AgentServiceError {
  return new AgentServiceError('invalid_response', { message: `invalid response: ${what}` })
}

function str(rec: Record<string, unknown>, key: string, what: string): string {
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

function isoMs(rec: Record<string, unknown>, key: string, what: string): number {
  const ms = Date.parse(str(rec, key, what))
  if (!Number.isFinite(ms)) throw invalid(`${what}.${key}`)
  return ms
}

// ── SIWE（EIP-4361）───────────────────────────────────────────────────────────

export interface SiweNonceInfo {
  nonce: string
  /** 代理服務設定的主控台 host（等於本網站的 location.host 才可以簽） */
  domain: string
  /** 代理服務設定的主控台 origin */
  uri: string
  chainId: number
}

/** 解析 `GET /console/siwe/nonce` 的回應。 */
export function parseNonceResponse(body: unknown): SiweNonceInfo {
  if (!isObject(body)) throw invalid('nonce')
  const nonce = str(body, 'nonce', 'nonce')
  const chainId = body.chainId
  if (!NONCE_RE.test(nonce)) throw invalid('nonce.nonce')
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw invalid('nonce.chainId')
  if (body.version !== undefined && body.version !== '1') throw invalid('nonce.version')
  return { nonce, domain: str(body, 'domain', 'nonce'), uri: str(body, 'uri', 'nonce'), chainId }
}

export interface SiweFields {
  scheme?: string | null
  domain: string
  address: string
  statement?: string | null
  uri: string
  version?: string
  chainId: number
  nonce: string
  issuedAt: string
  expirationTime?: string | null
  notBefore?: string | null
  requestId?: string | null
  resources?: string[]
}

const SIWE_HEADER_SUFFIX = ' wants you to sign in with your Ethereum account:'

/**
 * 組裝 EIP-4361 訊息；與 Backend/agent-service/src/siwe/message.js 的 buildSiweMessage 逐行相同。
 * 位址必須是 EIP-55 校驗和格式；任何欄位含換行就拋出（避免把不同的欄位拼成同一行）。
 */
export function buildSiweMessage(f: SiweFields): string {
  const version = f.version ?? '1'
  const checks: [string, string | null | undefined][] = [
    ['scheme', f.scheme],
    ['domain', f.domain],
    ['statement', f.statement],
    ['uri', f.uri],
    ['nonce', f.nonce],
    ['issuedAt', f.issuedAt],
    ['expirationTime', f.expirationTime],
    ['notBefore', f.notBefore],
    ['requestId', f.requestId],
    ...(f.resources ?? []).map((r): [string, string] => ['resource', r]),
  ]
  for (const [name, value] of checks) {
    if (value !== undefined && value !== null && /[\r\n]/.test(value)) throw new Error(`SIWE ${name} 含有換行`)
  }
  if (getAddress(f.address) !== f.address) throw new Error('SIWE 位址必須是 EIP-55 校驗和格式')
  const lines = [
    `${f.scheme ? `${f.scheme}://` : ''}${f.domain}${SIWE_HEADER_SUFFIX}`,
    f.address,
    '',
    ...(f.statement ? [f.statement, ''] : ['']),
    `URI: ${f.uri}`,
    `Version: ${version}`,
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
  ]
  if (f.expirationTime) lines.push(`Expiration Time: ${f.expirationTime}`)
  if (f.notBefore) lines.push(`Not Before: ${f.notBefore}`)
  if (f.requestId) lines.push(`Request ID: ${f.requestId}`)
  if (f.resources && f.resources.length > 0) lines.push('Resources:', ...f.resources.map((r) => `- ${r}`))
  return lines.join('\n')
}

export interface SiweExpectation {
  /** 這個網站的 host（location.host）：訊息的 domain 必須等於它 */
  host: string
  /** 這個網站的 origin（location.origin）：訊息的 uri 的 origin 必須等於它 */
  origin: string
  /** NEXT_PUBLIC_CHAIN_ID */
  chainId: number
}

/**
 * 核對代理服務回傳的登入設定與這個網站一致。不一致拋 AgentServiceError('siwe_mismatch')：
 * 簽名的訊息是由瀏覽器依「自己的 origin」組出的，代理服務無權指定要簽哪個網站的登入。
 */
export function checkNonceInfo(info: SiweNonceInfo, expected: SiweExpectation): void {
  let uriOrigin = ''
  try {
    uriOrigin = new URL(info.uri).origin
  } catch {
    throw new AgentServiceError('siwe_mismatch', { code: 'uri' })
  }
  if (info.domain !== expected.host) throw new AgentServiceError('siwe_mismatch', { code: 'domain' })
  if (uriOrigin !== expected.origin) throw new AgentServiceError('siwe_mismatch', { code: 'uri' })
  if (info.chainId !== expected.chainId) throw new AgentServiceError('siwe_mismatch', { code: 'chain' })
}

/** 組出要簽的登入訊息（先核對 nonce 回應）。address 可以是任意大小寫，訊息一律用 EIP-55。 */
export function buildLoginMessage(args: { info: SiweNonceInfo; address: string; expected: SiweExpectation; now: Date; validityMs?: number }): { message: string; issuedAt: string; expirationTime: string } {
  checkNonceInfo(args.info, args.expected)
  if (!isAddress(args.address, { strict: false })) throw new Error('address invalid')
  const validity = args.validityMs ?? SIWE_VALIDITY_MS
  if (!(validity > 0 && validity <= SIWE_MAX_VALIDITY_MS)) throw new Error('SIWE 有效期必須在 1 小時以內')
  const issuedAt = args.now.toISOString()
  const expirationTime = new Date(args.now.getTime() + validity).toISOString()
  const message = buildSiweMessage({
    domain: args.info.domain,
    address: getAddress(args.address),
    statement: SIWE_STATEMENT,
    uri: args.info.uri,
    version: '1',
    chainId: args.info.chainId,
    nonce: args.info.nonce,
    issuedAt,
    expirationTime,
  })
  return { message, issuedAt, expirationTime }
}

// ── 登入狀態（只在記憶體）────────────────────────────────────────────────────

export interface AgentSession {
  /** Bearer 權杖：只放記憶體，不寫入任何儲存空間 */
  token: string
  /** 登入的錢包地址（EIP-55） */
  address: string
  /** 權杖到期時間（毫秒） */
  expiresAtMs: number
}

type Listener = () => void

/**
 * 登入狀態的保管處（規劃 6.1、6.2：權杖只存在記憶體）。實作成可訂閱的外部 store，給 useSyncExternalStore 用；
 * 狀態物件不可變，內容沒變時 get() 回傳同一個參考。
 */
export class AgentSessionStore {
  private session: AgentSession | null = null
  /** 這個權杖的錢包是被核准流程「自動登出 Privy」的：流程還在輪詢結果時，錢包登出不結束代理服務的登入（見 sessionEndAction） */
  private keptToken: string | null = null
  private listeners = new Set<Listener>()

  get(): AgentSession | null {
    return this.session
  }

  set(session: AgentSession): void {
    this.session = session
    this.keptToken = null
    this.emit()
  }

  /** 清掉登入狀態。給了 token 時，只有目前的權杖就是它才清（避免晚到的 401 清掉剛重新登入的新權杖）。 */
  clear(onlyToken?: string): void {
    if (this.session === null) return
    if (onlyToken !== undefined && this.session.token !== onlyToken) return
    this.session = null
    this.keptToken = null
    this.emit()
  }

  /**
   * 核准流程交付完成、自動登出 Privy 之前呼叫：接下來錢包登出時，暫時保留代理服務的登入，讓流程能輪詢到結果。
   * 保留只到流程停下（完成、失敗、離開頁面）為止：那時呼叫 releaseKeep()，錢包仍是登出狀態就照常結束登入、撤銷權杖。
   * 否則已登出錢包的電腦仍留著可用的代理服務登入（可同意新的 OAuth client、拒絕請求），抵銷自動登出的目的。
   * 使用者自己登出錢包（沒有呼叫這個）時照舊結束登入。登出 Privy 失敗時也立刻取消標記（錢包仍連著，之後使用者自己登出要照常結束）。
   * 標記改變會通知訂閱者（useAgentService 以 useSyncExternalStore 讀取），取消標記後會立刻重新判斷是否結束登入。
   */
  keepThroughWalletLogout(): void {
    if (!this.session || this.keptToken === this.session.token) return
    this.keptToken = this.session.token
    this.emit()
  }

  /** 目前的權杖是否標記為「錢包自動登出時保留」 */
  isKeptThroughWalletLogout(): boolean {
    return this.session !== null && this.keptToken === this.session.token
  }

  /** 取消標記：流程停下，或登出 Privy 失敗（之後錢包是登出狀態就照常結束登入） */
  releaseKeep(): void {
    if (this.keptToken === null) return
    this.keptToken = null
    this.emit()
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    Array.from(this.listeners).forEach((listener) => listener())
  }
}

/** 全站共用的登入狀態（模組層級：換頁時保留，重新整理後消失） */
export const agentSessionStore = new AgentSessionStore()

/**
 * 錢包（Privy）的狀態代表「已經沒有可用的錢包」：未登入（disconnected）或已登入但沒有連線的錢包（no-wallet）。
 * loading（Privy 還在初始化、重新整理後恢復連線）與 unavailable（初始化逾時）不算：那時還不知道錢包是誰，不能因此登出。
 */
export function walletIsGone(status: string): boolean {
  return status === 'disconnected' || status === 'no-wallet'
}

/**
 * 登入狀態是否可用：沒有、已（快要）過期、登入的帳戶不是目前連線的錢包、或錢包已登出／斷線時都不可用。
 * wallet 為 null 且 walletGone 為 false 表示錢包「尚未連線完成」（loading），這時只看到期；
 * walletGone 為 true（walletIsGone(status)）表示錢包確定不在了：登入的帳戶已經沒有對應的錢包，不能再用。
 */
export function usableSession(session: AgentSession | null, wallet: string | null, nowMs: number, walletGone = false, keptThroughWalletLogout = false): AgentSession | null {
  if (!session) return null
  if (walletGone && !keptThroughWalletLogout) return null
  if (session.expiresAtMs - EXPIRY_MARGIN_MS <= nowMs) return null
  if (wallet !== null && !sameAddress(session.address, wallet)) return null
  return session
}

/**
 * 錢包狀態改變時，代理服務的登入要不要結束、推播訂閱要不要一起釋放。
 * - 錢包換成另一個帳戶：結束登入並釋放推播（這台裝置不該再收到前一個帳戶的通知；新帳戶 SIWE 登入時會改登記）。
 * - 核准流程交付後自動登出 Privy、流程還在輪詢（keptThroughWalletLogout）：暫不處理，讓流程輪詢到結果。
 *   流程停下時標記取消，若錢包仍是登出狀態，就落到下一條照常結束登入（AgentSessionStore.keepThroughWalletLogout）。
 * - 使用者自己登出錢包／斷線：結束登入、撤銷權杖，但**保留推播訂閱**。
 *   通知不含金額、供應商或請求內容，點開後仍要重新登入並簽名；若登出也撤訂閱，下一筆待簽請求就收不到通知。
 *   要停止這台裝置的通知，用代理服務的「登出」或推播卡片的關閉。
 * - 其他情況（錢包仍在載入、同一個帳戶）：不處理。
 */
export function sessionEndAction(
  stored: AgentSession | null,
  connectedAddress: string | null,
  walletGone: boolean,
  keptThroughWalletLogout = false,
): null | { releasePush: boolean } {
  if (!stored) return null
  if (connectedAddress !== null && !sameAddress(stored.address, connectedAddress)) return { releasePush: true }
  if (walletGone && !keptThroughWalletLogout) return { releasePush: false }
  return null
}

/**
 * 結束一個登入：先清掉記憶體裡的權杖（所有頁面與元件立刻看到未登入），再盡力通知代理服務。
 * 順序：① 清 store（同步）② 讓代理服務不再把推播送給這個帳戶（要用權杖，所以在撤銷之前）③ 撤銷這個登入的權杖。
 * ②③ 失敗都不拋錯：本機已忘掉權杖，伺服器端的登入會自己到期，推播訂閱則由 releasePush 自己處理失敗。
 */
export async function endAgentSession(args: {
  session: AgentSession | null
  store?: AgentSessionStore
  releasePush?: (token: string) => Promise<unknown>
  revoke?: (session: AgentSession) => Promise<unknown>
}): Promise<void> {
  const { session } = args
  if (!session) return
  const store = args.store ?? agentSessionStore
  // store 已經不是這個權杖（別的元件剛處理過，或已被 401 清掉）：不重複送請求
  if (store.get()?.token !== session.token) return
  store.clear(session.token)
  try {
    await args.releasePush?.(session.token)
  } catch {
    // 盡力而為
  }
  try {
    await args.revoke?.(session)
  } catch {
    // 盡力而為
  }
}

// ── 載入狀態（useAgentLoad）──────────────────────────────────────────────────

export type AgentLoadState<T> =
  | { status: 'idle' | 'loading'; data: T | null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string }

/** useAgentLoad 保存的狀態：記著它是為哪個 key 載入的 */
export interface HeldLoad<T> {
  key: string
  state: AgentLoadState<T>
}

/**
 * 目前這個 key 該呈現的載入狀態。保存的狀態若是為別的 key 載入的（換了授權請求編號、換了帳戶），
 * 它的資料不能再被當成目前的資料：授權頁會用它決定「同意」要送出哪一個請求。
 */
export function resolveLoadState<T>(held: HeldLoad<T>, key: string, enabled: boolean): AgentLoadState<T> {
  if (held.key === key) return held.state
  return { status: enabled ? 'loading' : 'idle', data: null, error: null }
}

/** 開始（重新）載入時的狀態：同一個 key 的重新載入保留舊資料（避免畫面閃爍），換了 key 就丟掉 */
export function startLoadState<T>(prev: HeldLoad<T>, key: string): HeldLoad<T> {
  return { key, state: { status: 'loading', data: prev.key === key ? prev.state.data : null, error: null } }
}

// ── 回應的解析 ──────────────────────────────────────────────────────────────

export interface OAuthConsentRequest {
  requestId: string
  client: {
    id: string
    /** 客戶端自報的名稱，不可信（只能當附註）；可能是 null */
    name: string | null
    /** redirect 的主機：可信的辨識資料 */
    redirectHost: string
    createdAtMs: number
  }
  redirectUri: string
  /** 授權的資源（MCP 網址）；請求沒帶時為 null */
  resource: string | null
  expiresAtMs: number
}

export function parseOAuthRequest(body: unknown): OAuthConsentRequest {
  if (!isObject(body)) throw invalid('oauth request')
  const client = body.client
  if (!isObject(client)) throw invalid('oauth request.client')
  // 代理服務一律回 nameTrusted=false；若哪天不是，也不採信（名稱始終當作不可信）
  return {
    requestId: str(body, 'requestId', 'oauth request'),
    client: {
      id: str(client, 'id', 'client'),
      name: optStr(client, 'name', 'client'),
      redirectHost: str(client, 'redirectHost', 'client'),
      createdAtMs: isoMs(client, 'createdAt', 'client'),
    },
    redirectUri: str(body, 'redirectUri', 'oauth request'),
    resource: optStr(body, 'resource', 'oauth request'),
    expiresAtMs: isoMs(body, 'expiresAt', 'oauth request'),
  }
}

export type ClientStatus = 'active' | 'expired' | 'revoked'

export interface AgentClientInfo {
  id: string
  redirectHost: string
  name: string | null
  createdAtMs: number
  lastUsedAtMs: number | null
  firstAuthorizedAtMs: number
  lastAuthorizedAtMs: number
  activeAuthorizations: number
  status: ClientStatus
  /** 允許這個客戶端自主付款（在支出委託額度內不用逐筆核准）；預設關閉 */
  autonomous: boolean
}

export function parseClients(body: unknown): AgentClientInfo[] {
  if (!isObject(body) || !Array.isArray(body.clients)) throw invalid('clients')
  return body.clients.map((raw): AgentClientInfo => {
    if (!isObject(raw)) throw invalid('clients[]')
    const status = raw.status
    if (status !== 'active' && status !== 'expired' && status !== 'revoked') throw invalid('clients[].status')
    const active = raw.activeAuthorizations
    if (typeof active !== 'number' || !Number.isSafeInteger(active) || active < 0) throw invalid('clients[].activeAuthorizations')
    const lastUsed = optStr(raw, 'lastUsedAt', 'client')
    const lastUsedMs = lastUsed === null ? null : Date.parse(lastUsed)
    if (lastUsedMs !== null && !Number.isFinite(lastUsedMs)) throw invalid('clients[].lastUsedAt')
    return {
      id: str(raw, 'id', 'client'),
      redirectHost: str(raw, 'redirectHost', 'client'),
      name: optStr(raw, 'name', 'client'),
      createdAtMs: isoMs(raw, 'createdAt', 'client'),
      lastUsedAtMs: lastUsedMs,
      firstAuthorizedAtMs: isoMs(raw, 'firstAuthorizedAt', 'client'),
      lastAuthorizedAtMs: isoMs(raw, 'lastAuthorizedAt', 'client'),
      activeAuthorizations: active,
      status,
      autonomous: raw.autonomous === true,
    }
  })
}

/** 憑證編號：UUID 或 0x 開頭的 bytes32 雜湊（與代理服務 payments/inputs.js 的 parseMacaroonId 相同） */
export const MACAROON_ID_RE = /^(0x[0-9a-fA-F]{64}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

/** 憑證清單的一列（`GET /console/credentials`，格式見 Backend/agent-service/src/payments/service.js 的 sessionSummary） */
export interface AgentCredentialInfo {
  /** 憑證編號（UUID，沒有時是雜湊）：證據存放的鍵 */
  macaroonId: string
  macaroonIdHash: string | null
  provider: string
  /** active、expired、key_destroyed、deactivated、unknown、broken；保留原字串，新增的狀態不會讓清單壞掉 */
  state: string
  reason: string | null
  strict: boolean
  /** 金額一律是 6 位小數的整數最小單位（字串） */
  pricePerCall: string
  maxLock: string
  spent: string
  calls: number
  expiresAtMs: number | null
  requestId: string | null
  keyDestroyedAtMs: number | null
  deactivatedAtMs: number | null
  /** 由委派金鑰簽發（支出委託）；擁有者本人簽的憑證是 false */
  delegated: boolean
  /** 委託編號（委託簽發的憑證）；其他為 null */
  mandateHash: string | null
  /** 簽發這張憑證的金鑰地址（委託簽發的是委派金鑰）；沒有時為 null */
  signer: string | null
}

function amountStr(rec: Record<string, unknown>, key: string): string {
  const v = rec[key]
  if (typeof v !== 'string' || !/^\d{1,40}$/.test(v)) throw invalid(`credential.${key}`)
  return v
}

function optIsoMs(rec: Record<string, unknown>, key: string): number | null {
  const v = optStr(rec, key, 'credential')
  if (v === null) return null
  const ms = Date.parse(v)
  if (!Number.isFinite(ms)) throw invalid(`credential.${key}`)
  return ms
}

/** 0x 開頭的 32 位元組雜湊；沒有或 null 是 null，格式錯誤拋出 */
function optHash(v: unknown, what: string): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw invalid(what)
  return v.toLowerCase()
}

function optAddr(v: unknown, what: string): string | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw invalid(what)
  return getAddress(v)
}

export function parseCredentials(body: unknown): AgentCredentialInfo[] {
  if (!isObject(body) || !Array.isArray(body.credentials)) throw invalid('credentials')
  return body.credentials.map((raw): AgentCredentialInfo => {
    if (!isObject(raw)) throw invalid('credentials[]')
    const macaroonId = str(raw, 'macaroon_id', 'credential')
    if (!MACAROON_ID_RE.test(macaroonId)) throw invalid('credential.macaroon_id')
    const calls = raw.calls
    if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls < 0) throw invalid('credential.calls')
    return {
      macaroonId,
      macaroonIdHash: optStr(raw, 'macaroon_id_hash', 'credential'),
      provider: str(raw, 'provider', 'credential'),
      state: str(raw, 'state', 'credential'),
      reason: optStr(raw, 'reason', 'credential'),
      strict: raw.strict === true,
      pricePerCall: amountStr(raw, 'price_per_call'),
      maxLock: amountStr(raw, 'max_lock'),
      spent: amountStr(raw, 'spent'),
      calls,
      expiresAtMs: optIsoMs(raw, 'expires_at'),
      requestId: optStr(raw, 'request_id', 'credential'),
      keyDestroyedAtMs: optIsoMs(raw, 'key_destroyed_at'),
      deactivatedAtMs: optIsoMs(raw, 'deactivated_at'),
      delegated: raw.delegated === true,
      // 欄位名稱兩種寫法都接受：既有欄位是 snake_case，委託的新欄位在契約中是 camelCase
      mandateHash: optHash(raw.mandateHash ?? raw.mandate_hash, 'credential.mandateHash'),
      signer: optAddr(raw.signer, 'credential.signer'),
    }
  })
}

// ── 支出委託（AGENT_MANDATE_PLAN_2026-12；契約見 libs/agent-mandates.ts）────────────────────────

function unixField(rec: Record<string, unknown>, key: string, what: string): number {
  const v = rec[key]
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw invalid(`${what}.${key}`)
  return v
}

/** 委託欄位：金額是十進位字串、時間是 Unix 秒；格式不對就當成無效回應（內容的規則由 libs/mandate.ts 核對） */
export function parseMandateFields(raw: unknown, what = 'mandate'): MandateFields {
  if (!isObject(raw)) throw invalid(what)
  const amount = (key: string): string => {
    const v = raw[key]
    if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v)) throw invalid(`${what}.${key}`)
    return v
  }
  const addr = (key: string): string => {
    const v = raw[key]
    if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw invalid(`${what}.${key}`)
    return getAddress(v)
  }
  const salt = raw.salt
  if (typeof salt !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(salt)) throw invalid(`${what}.salt`)
  return {
    owner: addr('owner'),
    delegate: addr('delegate'),
    maxPerLock: amount('maxPerLock'),
    totalCap: amount('totalCap'),
    validAfter: unixField(raw, 'validAfter', what),
    expiresAt: unixField(raw, 'expiresAt', what),
    registerBy: unixField(raw, 'registerBy', what),
    salt: salt.toLowerCase(),
  }
}

export function parsePreparedMandate(body: unknown): PreparedMandate {
  if (!isObject(body)) throw invalid('prepare')
  const hash = optHash(body.mandateHash, 'prepare.mandateHash')
  if (hash === null) throw invalid('prepare.mandateHash')
  const sig = body.delegateSignature
  if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) throw invalid('prepare.delegateSignature')
  return { mandate: parseMandateFields(body.mandate, 'prepare.mandate'), mandateHash: hash, delegateSignature: sig }
}

export function parseServiceMandates(body: unknown): ServiceMandate[] {
  if (!isObject(body) || !Array.isArray(body.mandates)) throw invalid('mandates')
  return body.mandates.map((raw): ServiceMandate => {
    if (!isObject(raw)) throw invalid('mandates[]')
    const status = raw.status
    if (status !== 'PREPARED' && status !== 'ACTIVE' && status !== 'RETIRED') throw invalid('mandates[].status')
    const hash = optHash(raw.mandateHash, 'mandates[].mandateHash')
    if (hash === null) throw invalid('mandates[].mandateHash')
    const calls = raw.todayCalls
    if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls < 0) throw invalid('mandates[].todayCalls')
    const delegateAddress = optAddr(raw.delegateAddress, 'mandates[].delegateAddress')
    if (delegateAddress === null) throw invalid('mandates[].delegateAddress')
    const optMs = (key: string): number | null => {
      const v = optStr(raw, key, 'mandate')
      if (v === null) return null
      const ms = Date.parse(v)
      if (!Number.isFinite(ms)) throw invalid(`mandates[].${key}`)
      return ms
    }
    return {
      mandateHash: hash,
      delegateAddress,
      mandate: parseMandateFields(raw.mandate, 'mandates[].mandate'),
      status: status as ServiceMandateStatus,
      retiredReason: optStr(raw, 'retiredReason', 'mandate'),
      todayCalls: calls,
      createdAtMs: isoMs(raw, 'createdAt', 'mandate'),
      activatedAtMs: optMs('activatedAt'),
      retiredAtMs: optMs('retiredAt'),
    }
  })
}

/** 客戶端的種類：實際上只分得出 claude.ai 與本機的 Claude Code（規劃 6.2 的「客戶端的顯示」） */
export type ClientKind = 'claude-web' | 'loopback' | 'other'

export function clientKind(redirectHost: string): ClientKind {
  if (redirectHost === 'claude.ai') return 'claude-web'
  if (redirectHost === 'localhost' || redirectHost === '127.0.0.1') return 'loopback'
  return 'other'
}

// ── 轉址的檢查 ──────────────────────────────────────────────────────────────

/**
 * 同意或拒絕後，瀏覽器只會前往「claude.ai（https）或 loopback（http 的 localhost／127.0.0.1）」。
 * 這是縱深防禦：代理服務的 redirect_uri 白名單（DCR 時與授權時）已經限制了同樣的範圍，
 * 但主控台不能因為伺服器回了什麼網址就照辦（被入侵的代理服務可以把授權碼送去任何地方）。
 * 帳號密碼、非預設埠的 https、其他主機一律拒絕；loopback 的任意埠是 Claude Code 的正常用法。
 */
export function isAllowedRedirect(value: string): boolean {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return false
  }
  if (u.username !== '' || u.password !== '') return false
  if (u.protocol === 'https:') return u.hostname === 'claude.ai' && u.port === ''
  if (u.protocol === 'http:') return u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  return false
}

/**
 * 呼叫 consent「之前」先檢查授權請求的 redirect_uri（來自 `GET /console/oauth/request/:id`）。
 * 代理服務的 consent 一呼叫就會消耗掉這個請求（不論同意或拒絕都只能用一次），所以不能先呼叫、再看它回了什麼：
 * redirect_uri 不在允許範圍時，這裡拋 redirect_blocked（code: before_consent），呼叫端不得送出 consent，請求保持原樣（等它自己過期）。
 * 通過時回傳「事先檢查過的」redirect_uri，之後 consent 回傳的網址必須與它對得上（checkConsentRedirect）。
 */
export function vetConsentRedirect(redirectUri: unknown): string {
  if (typeof redirectUri !== 'string' || !isAllowedRedirect(redirectUri)) throw new AgentServiceError('redirect_blocked', { code: 'before_consent' })
  return redirectUri
}

/** 代理服務在 redirect_uri 上只會加這幾個查詢參數（RFC 6749 §4.1.2：code、state；錯誤時 error、error_description） */
const CONSENT_ADDED_PARAMS = new Set(['code', 'state', 'error', 'error_description'])

/**
 * 核對 `POST /console/oauth/consent` 回傳的 redirect_url 與「事先檢查過的 redirect_uri」一致：
 *   - 兩者都在允許範圍內，而且協定、主機、埠與路徑完全相同，沒有 fragment；
 *   - redirect_uri 原有的查詢參數原樣保留，伺服器只能另外加上 code、state、error、error_description。
 * 通過時回傳網址，否則拋出（此時請求已被消耗，只是不前往）。
 */
export function checkConsentRedirect(redirectUrl: unknown, vettedRedirectUri: string): string {
  if (typeof redirectUrl !== 'string' || !isAllowedRedirect(redirectUrl)) throw new AgentServiceError('redirect_blocked')
  try {
    const got = new URL(redirectUrl)
    const vetted = new URL(vettedRedirectUri)
    if (!isAllowedRedirect(vettedRedirectUri)) throw new AgentServiceError('redirect_blocked')
    if (got.origin !== vetted.origin || got.pathname !== vetted.pathname || got.hash !== '') throw new AgentServiceError('redirect_blocked')
    const keys = new Set([...Array.from(got.searchParams.keys()), ...Array.from(vetted.searchParams.keys())])
    keys.forEach((key) => {
      if (CONSENT_ADDED_PARAMS.has(key)) return
      const a = got.searchParams.getAll(key)
      const b = vetted.searchParams.getAll(key)
      if (a.length !== b.length || a.some((v, i) => v !== b[i])) throw new AgentServiceError('redirect_blocked')
    })
  } catch (error) {
    if (error instanceof AgentServiceError) throw error
    throw new AgentServiceError('redirect_blocked')
  }
  return redirectUrl
}

// ── 客戶端 ──────────────────────────────────────────────────────────────────

export interface AgentServiceOptions {
  /** 代理服務的 origin（appConfig.agentServiceUrl） */
  baseUrl: string
  /** 登入狀態；預設用全站共用的 agentSessionStore */
  store?: AgentSessionStore
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

export type SignMessage = (message: string) => Promise<string>

export interface AgentServiceClient {
  readonly baseUrl: string
  /** 完整的登入流程：nonce → 組訊息 → 簽名 → verify → 存進記憶體。回傳登入狀態。 */
  signIn(args: { address: string; expected: SiweExpectation; signMessage: SignMessage }): Promise<AgentSession>
  logout(): Promise<void>
  /** 用指定的登入狀態撤銷伺服器端的權杖（不看 store；呼叫端通常已先清掉 store）。本機的相同權杖一併忘掉。 */
  revokeSession(session: AgentSession): Promise<void>
  getOAuthRequest(requestId: string): Promise<OAuthConsentRequest>
  /** 同意或拒絕；回傳已核對過的 redirect 網址（尚未前往）。autonomous 只在同意時送出（預設關閉：每筆付款仍由擁有者核准） */
  consent(request: OAuthConsentRequest, approve: boolean, options?: { autonomous?: boolean }): Promise<{ redirectUrl: string; approved: boolean }>
  listClients(): Promise<AgentClientInfo[]>
  revokeClient(clientId: string): Promise<void>
  /** 開關這個客戶端的自主付款（`POST /console/clients/:id/autonomous`）；回傳伺服器確認後的值 */
  setClientAutonomous(clientId: string, enabled: boolean): Promise<boolean>
  /** 產生新的委派金鑰與候選委託（`POST /console/mandates/prepare`）；回傳的內容必須先通過 libs/mandate.ts 的 verifyPreparedMandate */
  prepareMandate(request: PrepareMandateRequest): Promise<PreparedMandate>
  /** 這個擁有者的委託（`GET /console/mandates`，最新的在前） */
  listMandates(): Promise<ServiceMandate[]>
  /** 永久銷毀委派金鑰並標為 RETIRED（`POST /console/mandates/:hash/retire`）；不會在鏈上撤銷，冪等 */
  retireMandate(mandateHash: string): Promise<void>
  /** 白名單（`GET /console/allowlist`，最舊的在前）；格式不對的項目丟掉 */
  listAllowlist(): Promise<AllowlistEntry[]>
  /** 新增（201）；同樣的地址或主機已存在時只更新暱稱（200，created=false） */
  addAllowlistEntry(input: { kind: AllowlistKind; value: string; label?: string }): Promise<{ entry: AllowlistEntry; created: boolean }>
  /** 刪除（`POST /console/allowlist/:id/delete`）；找不到時拋 not_found */
  removeAllowlistEntry(id: string): Promise<void>
  /** 這個擁有者的憑證（會話）清單：`GET /console/credentials` */
  listCredentials(): Promise<AgentCredentialInfo[]>
  /** 一張憑證的證據（原始 JSON）：`GET /console/credentials/:macaroonId/evidence`。只確認是 JSON 物件，內容由呼叫端（libs/agent-evidence-store.ts）檢查 */
  getCredentialEvidence(macaroonId: string): Promise<Record<string, unknown>>
}

export function createAgentServiceClient(opts: AgentServiceOptions): AgentServiceClient {
  const store = opts.store ?? agentSessionStore
  const doFetch = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
  const now = opts.now ?? Date.now
  const base = opts.baseUrl.replace(/\/+$/, '')

  async function request(method: 'GET' | 'POST', path: string, init: { auth: boolean; body?: unknown; session?: AgentSession }): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    let token: string | undefined
    if (init.auth) {
      const session = init.session ?? store.get()
      if (!session || session.expiresAtMs - EXPIRY_MARGIN_MS <= now()) {
        store.clear(session?.token)
        throw new AgentServiceError('unauthorized')
      }
      token = session.token
      headers.Authorization = `Bearer ${token}`
    }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
        // 權杖放在標頭，不使用 cookie（規劃 6.1）
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      })
    } catch (error) {
      throw new AgentServiceError(controller.signal.aborted ? 'timeout' : 'network', { message: error instanceof Error ? error.message : undefined })
    } finally {
      clearTimeout(timer)
    }
    let json: unknown = null
    try {
      json = await response.json()
    } catch {
      json = null
    }
    if (response.status === 401 && init.auth) {
      store.clear(token)
      throw new AgentServiceError('unauthorized', { status: 401 })
    }
    if (!response.ok) {
      const code = isObject(json) && typeof json.error === 'string' ? json.error.slice(0, 64) : undefined
      const retry = Number(response.headers.get('retry-after'))
      throw new AgentServiceError('http', {
        status: response.status,
        code,
        retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : undefined,
      })
    }
    return json
  }

  return {
    baseUrl: base,

    async signIn({ address, expected, signMessage }) {
      const info = parseNonceResponse(await request('GET', '/console/siwe/nonce', { auth: false }))
      const { message } = buildLoginMessage({ info, address, expected, now: new Date(now()) })
      const signature = await signMessage(message)
      // EOA 的簽名是 65 位元組；其他長度（ERC-1271、ERC-6492 包裝）代理服務不接受（D12）
      if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new AgentServiceError('http', { status: 401, code: 'invalid_signature' })
      const body = await request('POST', '/console/siwe/verify', { auth: false, body: { message, signature } })
      if (!isObject(body)) throw invalid('verify')
      const token = str(body, 'token', 'verify')
      if (body.tokenType !== undefined && body.tokenType !== 'Bearer') throw invalid('verify.tokenType')
      const signedAddress = str(body, 'address', 'verify')
      if (!sameAddress(signedAddress, address)) throw invalid('verify.address')
      const session: AgentSession = { token, address: getAddress(address), expiresAtMs: isoMs(body, 'expiresAt', 'verify') }
      store.set(session)
      return session
    },

    async logout() {
      const session = store.get()
      if (!session) return
      try {
        await request('POST', '/console/logout', { auth: true, body: {} })
      } finally {
        // 不論伺服器是否回應成功，本機都忘掉權杖
        store.clear(session.token)
      }
    },

    async revokeSession(session) {
      try {
        await request('POST', '/console/logout', { auth: true, body: {}, session })
      } finally {
        store.clear(session.token)
      }
    },

    async getOAuthRequest(requestId) {
      if (!SERVICE_ID_RE.test(requestId)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      return parseOAuthRequest(await request('GET', `/console/oauth/request/${encodeURIComponent(requestId)}`, { auth: true }))
    },

    async consent(req, approve, options = {}) {
      // 順序重要：consent 一呼叫請求就被消耗，所以先用 GET 取得的 redirect_uri 做白名單檢查，不通過就不送出
      const vetted = vetConsentRedirect(req.redirectUri)
      const body = await request('POST', '/console/oauth/consent', { auth: true, body: { request_id: req.requestId, approve, ...(approve && options.autonomous === true ? { autonomous: true } : {}) } })
      if (!isObject(body)) throw invalid('consent')
      // 同意後再核對回傳的網址與事先檢查過的 redirect_uri 一致；伺服器回報的結果也必須與使用者按的一致
      const redirectUrl = checkConsentRedirect(body.redirect_url, vetted)
      if (body.approved !== approve) throw invalid('consent.approved')
      return { redirectUrl, approved: approve }
    },

    async listClients() {
      return parseClients(await request('GET', '/console/clients', { auth: true }))
    },

    async revokeClient(clientId) {
      if (!SERVICE_ID_RE.test(clientId)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      await request('POST', `/console/clients/${encodeURIComponent(clientId)}/revoke`, { auth: true, body: {} })
    },

    async setClientAutonomous(clientId, enabled) {
      if (!SERVICE_ID_RE.test(clientId)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      const body = await request('POST', `/console/clients/${encodeURIComponent(clientId)}/autonomous`, { auth: true, body: { enabled } })
      if (!isObject(body) || typeof body.autonomous !== 'boolean') throw invalid('autonomous')
      return body.autonomous
    },

    async prepareMandate(req) {
      const body = await request('POST', '/console/mandates/prepare', {
        auth: true,
        body: {
          maxPerLock: req.maxPerLock.toString(),
          totalCap: req.totalCap.toString(),
          validAfter: req.validAfter,
          expiresAt: req.expiresAt,
          registerBy: req.registerBy,
        },
      })
      return parsePreparedMandate(body)
    },

    async listMandates() {
      return parseServiceMandates(await request('GET', '/console/mandates', { auth: true }))
    },

    async retireMandate(mandateHash) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(mandateHash)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      await request('POST', `/console/mandates/${mandateHash.toLowerCase()}/retire`, { auth: true, body: {} })
    },

    async listAllowlist() {
      const body = await request('GET', '/console/allowlist', { auth: true })
      if (!isObject(body) || !Array.isArray(body.entries)) throw invalid('allowlist')
      return parseAllowlistEntries(body)
    },

    async addAllowlistEntry({ kind, value, label }) {
      const body = await request('POST', '/console/allowlist', { auth: true, body: label ? { kind, value, label } : { kind, value } })
      if (!isObject(body) || typeof body.created !== 'boolean') throw invalid('allowlist.add')
      const entry = parseAllowlistEntry(body.entry)
      if (!entry) throw invalid('allowlist.entry')
      return { entry, created: body.created }
    },

    async removeAllowlistEntry(id) {
      if (!SERVICE_ID_RE.test(id)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      await request('POST', `/console/allowlist/${encodeURIComponent(id)}/delete`, { auth: true, body: {} })
    },

    async listCredentials() {
      return parseCredentials(await request('GET', '/console/credentials', { auth: true }))
    },

    async getCredentialEvidence(macaroonId) {
      if (!MACAROON_ID_RE.test(macaroonId)) throw new AgentServiceError('http', { status: 404, code: 'not_found' })
      const body = await request('GET', `/console/credentials/${encodeURIComponent(macaroonId)}/evidence`, { auth: true })
      if (!isObject(body)) throw invalid('evidence')
      return body
    },
  }
}

/** claude.ai 與 Claude Code 加入 connector 時要貼的網址：代理服務預設的 MCP 資源網址（MCP_RESOURCE_URL 的預設值） */
export function mcpConnectorUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/mcp`
}
