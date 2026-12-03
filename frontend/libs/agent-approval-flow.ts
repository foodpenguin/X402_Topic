import { isAddress, recoverTypedDataAddress, type Hex } from 'viem'
import { t } from '@/libs/i18n'
import {
  ApprovalApiError,
  describeApprovalError,
  isTerminalStatus,
  isTransientApprovalError,
  parseRequirementsChanged,
  type ApprovalStatus,
  type ApprovalView,
  type ApprovalsApi,
  type DeliverBody,
  type ReprobeInfo,
} from '@/libs/agent-approvals'
import {
  checkLockAuthorization,
  checkSessionKeyGrant,
  lockAuthorizationTypedData,
  macaroonIdToBytes32,
  sessionKeyTypedData,
  transferWithAuthorizationTypedData,
  type LockAuthorizationProblemCode,
  type SessionKeyProblemCode,
} from '@/libs/agent-typed-data'
import { AgentServiceError } from '@/libs/agent-service'
import { isApiError } from '@/libs/api/errors'
import type { IssuedCredential, PreparedAuthorization } from '@/libs/api/credential-issue'
import type { PinnedDeployment } from '@/libs/config'
import { matchAllowlist, type AllowlistEntry } from '@/libs/agent-allowlist'
import { formatUsdc, hostnameFromEndpoint, USDC_DECIMALS } from '@/libs/format'
import { flowErrorMessage } from '@/libs/onchain'
import { parseDecimalInput, usdcDomainMatches } from '@/libs/protocol'
import { guardTypedData } from '@/libs/typed-data-guard'
import { isUserRejection } from '@/libs/wallet-select'

/**
 * 待簽付款的核准流程（AGENT_APPROVAL_PLAN_2026-12 第 2.2、2.3、3.1～3.4 節）。
 * 一個不含 React 與瀏覽器 API 的狀態機（ApprovalFlow）加上它用到的純函式；錢包、Gateway、代理服務、讀鏈都由 deps 注入，
 * 測試用假的實作取代（libs/__tests__/agent-approval-flow.test.mjs），React 的接線在 libs/hooks/useAgentApprovals.ts。
 *
 * settle402-batch：
 *   begin()    lock → reprobe（價格、端點有沒有變）→ 讀鏈核對供應商（Registry 狀態、質押、註冊時間、端點）→ review
 *   approve()  餘額 → Gateway prepare（立即回填 /prepared）→ 核對 prepare 回傳的授權 → 簽 LockAuthorization →
 *              POST /auth/macaroon → /session-key → 簽 SessionKey → /deliver → 輪詢到 DONE／FAILED／UNKNOWN
 * exact：
 *   begin()    lock → reprobe → 收款方（代理服務轉述，無法獨立驗證，一律要擁有者確認）→ review
 *   approve()  /exact/typed-data → 核對（付款人、收款人、金額、期限、USDC domain 對鏈上）→ 簽 TransferWithAuthorization →
 *              /exact/submit → 輪詢；409 requirements_changed 回到 review，顯示新舊條件，要重新確認
 *
 * 安全規則（每一條都有測試）：
 *   - 簽名前必經 guardTypedData（白名單、欄位定義、domain 的鏈與合約）；要簽的內容一律由主控台以釘選的部署自己重建，
 *     只取 Gateway／代理服務回傳的 macaroonId、nonce、期限，而且先通過 checkLockAuthorization／checkExactTypedData。
 *   - prepare 回傳的授權與請求（供應商、圈存上限、鏈、期限）不符就不簽。嚴格模式的圈存上限固定等於單次價格；
 *     非嚴格模式擁有者只能把上限調低（不得超過服務建議的上限）。
 *   - 價格、端點、收款方改變，或供應商新註冊／零質押／解除質押中，或 exact 的收款地址（無法獨立驗證），都要擁有者勾選確認才能核准。
 *   - 簽名失敗（含使用者取消）不會送出任何東西；同一份 prepare、簽名、憑證都留在記憶體，可以在原地重試，不會重複 prepare。
 *   - 重送冪等：deliver／submit 重試時，伺服器若回 invalid_state 且已在執行，視為已交付，直接輪詢，不重送。
 *   - 憑證交付給代理服務（exact 是送出授權）之後呼叫 afterSigning()（例如登出 Privy，清掉 15 分鐘免再驗證）；簽名請求過之後
 *     只要流程停下來（失敗、取消、離開頁面）也會呼叫，不會讓 Privy 留在已登入的狀態。
 *     不能在簽完、交付之前呼叫：登出 Privy 會讓主控台判定錢包離開，交付可能因代理服務的登入被結束而失敗（2026-12-03 手機實測）。
 *   - 核准那一刻，供應商、收款地址、金額、端點、模式與圈存上限就釘進 RunContext.req（取自擁有者看過的 review）：
 *     之後簽名只用這份快照，不再讀代理服務回傳、可能被改過的檢視。之後的回應與快照不符，回到 review 重新確認，不默默採用。
 */

// ── 常數 ────────────────────────────────────────────────────────────────────

/** prepare 的有效期（秒）：規劃 3.4，預設 1200，可用時間約 1050 秒 */
export const DEFAULT_TTL_SECONDS = 1200
/** 註冊不到這麼久的供應商視為新註冊（強警示） */
export const NEW_PROVIDER_SECONDS = 7 * 24 * 3600
/** 憑證剩餘有效期低於這個值就不再簽 SessionKey（代理服務要求至少剩 90 秒，另留餘裕） */
export const MIN_CREDENTIAL_REMAINING_SEC = 120
/** exact 授權的有效期上限（秒）：代理服務簽 300 秒，這裡容許時鐘誤差與餘裕 */
export const EXACT_MAX_VALIDITY_SEC = 900
export const EXACT_MIN_REMAINING_SEC = 20
export const EXACT_VALID_AFTER_SLACK_SEC = 30
export const POLL_INTERVAL_MS = 1_500
export const POLL_TIMEOUT_MS = 180_000
const POLL_MAX_CONSECUTIVE_ERRORS = 3
const DELIVER_RETRY_DELAYS_MS = [2_000, 4_000]

const ZERO = BigInt(0)
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const DECIMAL_RE = /^\d{1,78}$/

type Address = `0x${string}`
export type CheckResult<C extends string> = { ok: true } | { ok: false; code: C }

// ── 型別 ────────────────────────────────────────────────────────────────────

export type AckKey = 'changes' | 'provider' | 'payee'

export type FindingCode =
  | 'provider_unreadable'
  | 'provider_not_registered'
  | 'provider_inactive'
  | 'endpoint_mismatch'
  | 'recently_registered'
  | 'zero_stake'
  | 'unstaking'
  | 'payee_unverified'
  | 'payee_allowlisted'

export interface Finding {
  code: FindingCode
  level: 'info' | 'warn' | 'danger'
  /** 擋下核准（不能以勾選繞過） */
  blocking: boolean
  /** 需要擁有者勾選哪一項確認 */
  ack: AckKey | null
  params: string[]
}

/** 供應商在鏈上登記的資料（Registry.getProvider） */
export interface OnchainProvider {
  registered: boolean
  isActive: boolean
  endpointUrl: string
  stakeAmount: bigint
  /** Unix 秒；0 代表沒有 */
  registeredAt: number
  cooldownEnd: number
}

export interface ProviderAssessment {
  /** 鏈上登記的端點主機（以鏈上為準）；讀不到時 null */
  chainHost: string | null
  onchain: OnchainProvider | null
  findings: Finding[]
  blocking: boolean
  /** 符合的白名單項目（以供應商地址或鏈上登記的端點主機比對）；有的話，供應商警示不再要求勾選確認，但仍顯示 */
  allowlisted: AllowlistEntry | null
}

export interface PayeeAssessment {
  /** 目標網址的主機；無法解析時 null */
  host: string | null
  finding: Finding
  /** 符合的白名單項目（以收款地址或目標網址的主機比對）；有的話不需要確認收款地址 */
  allowlisted: AllowlistEntry | null
}

export interface ReviewChanges {
  price: { from: string; to: string } | null
  endpoint: { from: string; to: string } | null
  payTo: { from: string; to: string } | null
  /** 核准之後，代理服務回傳的請求換了供應商（只會出現在回到 review 的情形） */
  provider?: { from: string; to: string } | null
  /** 核准之後，代理服務回傳的請求換了模式（嚴格／非嚴格） */
  mode?: { from: boolean; to: boolean } | null
}

/**
 * 擁有者核准的那一刻，請求的內容（取自 review 組出來的檢視）。簽名只用這份快照；
 * 之後代理服務回傳的檢視只拿來比對，不一致就回到 review，不採用。
 */
export interface RequestSnapshot {
  id: string
  kind: ApprovalView['kind']
  provider: string | null
  payTo: string | null
  endpointUrl: string
  price: bigint
  strict: boolean
}

export function snapshotOf(view: Pick<ApprovalView, 'id' | 'kind' | 'provider' | 'payTo' | 'endpointUrl' | 'pricePerCall' | 'strict'>): RequestSnapshot {
  return { id: view.id, kind: view.kind, provider: view.provider, payTo: view.payTo, endpointUrl: view.endpointUrl, price: BigInt(view.pricePerCall), strict: view.strict }
}

export interface CapRange {
  strict: boolean
  /** 圈存上限可選的最小值（= 單次價格） */
  min: bigint
  /** 可選的最大值：嚴格模式等於單次價格，否則是服務建議的上限（不超過服務的上限） */
  max: bigint
  chosen: bigint
}

export interface ReviewModel {
  kind: ApprovalView['kind']
  probe: ReprobeInfo | null
  changes: ReviewChanges
  hasChanges: boolean
  provider: ProviderAssessment | null
  payee: PayeeAssessment | null
  cap: CapRange
  /** 可動用餘額（最小單位）；讀不到時 null，簽發時 Gateway 仍會檢查 */
  balance: bigint | null
  requiredAcks: AckKey[]
  blockers: Finding[]
  /** 擁有者看到的請求內容；核准時釘成簽名用的快照 */
  subject: RequestSnapshot
}

export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'skipped'
export interface FlowStep {
  key: StepKey
  state: StepState
  detail: string | null
}

export type StepKey =
  | 'lock'
  | 'reprobe'
  | 'chain'
  | 'payee'
  | 'balance'
  | 'prepare'
  | 'sign_lock'
  | 'issue'
  | 'session_key'
  | 'sign_session'
  | 'typed_data'
  | 'sign'
  | 'deliver'
  | 'submit'
  | 'execute'

export const SETTLE_STEPS: StepKey[] = ['lock', 'reprobe', 'chain', 'balance', 'prepare', 'sign_lock', 'issue', 'session_key', 'sign_session', 'deliver', 'execute']
export const EXACT_STEPS: StepKey[] = ['lock', 'reprobe', 'payee', 'typed_data', 'sign', 'submit', 'execute']

export function stepLabel(key: StepKey): string {
  switch (key) {
    case 'lock':
      return t("鎖定給這個瀏覽器")
    case 'reprobe':
      return t("重新探測價格與端點")
    case 'chain':
      return t("讀鏈核對供應商")
    case 'payee':
      return t("核對收款方")
    case 'balance':
      return t("確認餘額")
    case 'prepare':
      return t("Gateway 配發憑證並核對授權")
    case 'sign_lock':
      return t("簽署圈存授權（LockAuthorization）")
    case 'issue':
      return t("Gateway 簽發憑證")
    case 'session_key':
      return t("取得會話金鑰地址")
    case 'sign_session':
      return t("簽署會話授權（SessionKey）")
    case 'typed_data':
      return t("取得並核對要簽的授權")
    case 'sign':
      return t("簽署 USDC 轉帳授權（EIP-3009）")
    case 'deliver':
      return t("交付憑證給代理服務")
    case 'submit':
      return t("交付授權給代理服務")
    case 'execute':
      return t("代理服務呼叫供應商")
  }
}

export type FlowPhase = 'idle' | 'starting' | 'review' | 'running' | 'finished' | 'failed'

export interface FlowFailure {
  step: StepKey | null
  message: string
  code: string | null
  /** 使用者在錢包取消簽名（不是錯誤，沒有送出任何東西） */
  cancelled: boolean
  /** 在原地按「重試」就能接續（簽名、prepare、憑證都還在記憶體） */
  retryable: boolean
  /** 按「重試」或「重新開始」之後還需要向錢包取簽名（畫面要先確認錢包條件、請求沒過期） */
  needsSigner: boolean
}

export interface FlowState {
  phase: FlowPhase
  view: ApprovalView
  steps: FlowStep[]
  review: ReviewModel | null
  acks: Record<AckKey, boolean>
  failure: FlowFailure | null
  /** 伺服器時鐘減本機時鐘（毫秒）；prepare 期限倒數用 */
  serverOffsetMs: number | null
  /** prepare 的期限（Unix 秒，Gateway 時鐘）；簽發完成後為 null */
  prepareDeadlineSec: number | null
  /** 輪詢到逾時：請求可能還在執行，可以再按「重新整理」 */
  pollTimedOut: boolean
  /** 拒絕後伺服器回的警告（例如已簽發的憑證仍鎖定到期限） */
  warning: string | null
  /** 最後一個簽名已完成（之後不再需要錢包） */
  signingDone: boolean
}

export function noAcks(): Record<AckKey, boolean> {
  return { changes: false, provider: false, payee: false }
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

const sameAddress = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase()

/** 請求到期前還剩幾秒（以取得檢視當下的伺服器剩餘秒數推算，不依賴電腦時鐘與伺服器時鐘的差）。 */
export function secondsRemaining(view: Pick<ApprovalView, 'fetchedAtMs' | 'secondsLeft'>, nowMs: number): number {
  return Math.max(0, Math.ceil(view.secondsLeft - (nowMs - view.fetchedAtMs) / 1000))
}

/** USDC 最小單位 → 顯示用字串（只用於訊息） */
const usdcText = (amount: string | bigint): string => formatUsdc(amount.toString()) ?? amount.toString()

// ── 圈存上限 ────────────────────────────────────────────────────────────────

/** 這個請求圈存上限的可選範圍。嚴格模式固定等於單次價格；非嚴格模式從單次價格到服務建議的上限（不得更高）。 */
export function capRange(view: Pick<ApprovalView, 'strict' | 'pricePerCall' | 'suggestedCap'>): CapRange {
  const price = BigInt(view.pricePerCall)
  if (view.strict) return { strict: true, min: price, max: price, chosen: price }
  const suggested = BigInt(view.suggestedCap)
  const max = suggested >= price ? suggested : price
  return { strict: false, min: price, max, chosen: max }
}

export type CapProblemCode = 'strict_fixed' | 'below_price' | 'above_limit'

/** 擁有者要求的圈存上限是否可接受；嚴格模式只接受單次價格。 */
export function chooseCap(range: CapRange, requested: bigint): { ok: true; cap: bigint } | { ok: false; code: CapProblemCode } {
  if (range.strict) return requested === range.min ? { ok: true, cap: requested } : { ok: false, code: 'strict_fixed' }
  if (requested < range.min) return { ok: false, code: 'below_price' }
  if (requested > range.max) return { ok: false, code: 'above_limit' }
  return { ok: true, cap: requested }
}

export type CapInputProblemCode = 'invalid_amount' | CapProblemCode

/** 擁有者在圈存上限欄位輸入的文字：解析並核對範圍。不合規時簽名不得放行（畫面據此停用核准）。 */
export function parseCapInput(range: CapRange, text: string): { ok: true; cap: bigint } | { ok: false; code: CapInputProblemCode } {
  const parsed = parseDecimalInput(text, USDC_DECIMALS)
  if (parsed === null) return { ok: false, code: 'invalid_amount' }
  return chooseCap(range, parsed)
}

// ── 供應商與收款方的核對 ────────────────────────────────────────────────────

/**
 * 以鏈上資料評估 settle402 的供應商（規劃 2.2 第 3 點、3.2 第 2 步）。
 * 主機名稱以鏈上登記的端點為準；請求（代理服務轉述）的端點與鏈上不同就擋下。
 * onchain 為 null 表示讀鏈失敗：不能核對就不核准。
 */
export function assessProvider(input: {
  view: Pick<ApprovalView, 'provider' | 'endpointUrl'>
  onchain: OnchainProvider | null
  nowSec: number
  newProviderSeconds?: number
  /** 擁有者的白名單；沒有或讀不到時給空陣列（照常要求確認） */
  allowlist?: readonly AllowlistEntry[]
}): ProviderAssessment {
  const { view, onchain, nowSec } = input
  const allowlist = input.allowlist ?? []
  const findings: Finding[] = []
  const add = (code: FindingCode, level: Finding['level'], blocking: boolean, ack: AckKey | null, params: string[] = []) => findings.push({ code, level, blocking, ack, params })

  if (!onchain) {
    add('provider_unreadable', 'danger', true, null)
    return { chainHost: null, onchain: null, findings, blocking: true, allowlisted: null }
  }
  const chainHost = hostnameFromEndpoint(onchain.endpointUrl)
  if (!onchain.registered) add('provider_not_registered', 'danger', true, null)
  else if (!onchain.isActive) add('provider_inactive', 'danger', true, null)
  if (onchain.registered && onchain.endpointUrl !== view.endpointUrl) {
    add('endpoint_mismatch', 'danger', true, null, [chainHost ?? '?', hostnameFromEndpoint(view.endpointUrl) ?? '?'])
  }
  if (onchain.registered) {
    const window = input.newProviderSeconds ?? NEW_PROVIDER_SECONDS
    if (onchain.registeredAt > 0 && nowSec - onchain.registeredAt < window) add('recently_registered', 'warn', false, 'provider', [String(onchain.registeredAt)])
    if (onchain.stakeAmount === ZERO) add('zero_stake', 'warn', false, 'provider')
    if (onchain.cooldownEnd > 0) add('unstaking', 'warn', false, 'provider', [String(onchain.cooldownEnd)])
  }
  // 白名單只免去「供應商警示」的勾選確認：警示照常顯示；擋下核准的檢查（讀不到、沒註冊、已停用、端點不符）不受影響。
  // 端點主機用鏈上登記的，不用代理服務轉述的（轉述的可能被換掉）；只有註冊過的供應商才有鏈上端點可比對。
  // 註冊無須許可：任何人都能另外註冊一個登記同一主機的新供應商。所以只以網址相符時，「註冊不到 7 天」仍要勾選確認；
  // 以地址相符（擁有者自己存的供應商地址）才全部免除。
  const allowlisted = matchAllowlist(allowlist, { address: view.provider, endpointUrl: onchain.registered ? onchain.endpointUrl : null })
  if (allowlisted) {
    const byAddress = allowlisted.kind === 'address'
    for (const f of findings) if (f.ack === 'provider' && (byAddress || f.code !== 'recently_registered')) f.ack = null
  }
  return {
    chainHost,
    onchain,
    findings,
    blocking: findings.some((f) => f.blocking),
    allowlisted,
  }
}

/**
 * exact 的收款地址由代理服務轉述，主控台無法獨立驗證：預設要擁有者自己確認（規劃 2.2 第 3 點、3.3）。
 * 收款地址或目標網址的主機在擁有者的白名單內時，改為資訊提示、不需要勾選（地址是擁有者自己存的，不是轉述的）。
 * 轉述的地址與白名單的網址項目只靠主機相符：擁有者若只存了網址，換掉收款地址的請求也會相符，
 * 這是白名單「地址或網址擇一」的取捨；收款地址在畫面上仍完整顯示，改變時另有變更提示。
 */
export function assessPayee(input: { endpointUrl: string; payTo?: string | null; allowlist?: readonly AllowlistEntry[] }): PayeeAssessment {
  const host = hostnameFromEndpoint(input.endpointUrl)
  const allowlisted = matchAllowlist(input.allowlist ?? [], { address: input.payTo ?? null, endpointUrl: input.endpointUrl })
  if (allowlisted) return { host, finding: { code: 'payee_allowlisted', level: 'info', blocking: false, ack: null, params: [host ?? '?'] }, allowlisted }
  return { host, finding: { code: 'payee_unverified', level: 'warn', blocking: false, ack: 'payee', params: [host ?? '?'] }, allowlisted: null }
}

/** 找出 finding 的說明文字（繁中／英文） */
export function findingMessage(f: Finding): string {
  switch (f.code) {
    case 'provider_unreadable':
      return t("讀不到供應商的鏈上資料，不能核准。請稍後再試。")
    case 'provider_not_registered':
      return t("這個位址沒有註冊為供應商，不能核准。")
    case 'provider_inactive':
      return t("這個供應商已停用，不能核准。")
    case 'endpoint_mismatch':
      return t("端點主機（{1}）與鏈上登記的（{0}）不同，請求可能被換掉，不能核准。", f.params[0] ?? '?', f.params[1] ?? '?')
    case 'recently_registered':
      return t("這個供應商註冊不到 7 天，請小心。")
    case 'zero_stake':
      return t("這個供應商沒有質押，爭議時沒有質押可補償。")
    case 'unstaking':
      return t("這個供應商正在解除質押。")
    case 'payee_unverified':
      return t("收款地址由代理服務轉述，無法獨立驗證。請自己確認。")
    case 'payee_allowlisted':
      return t("這個付款對象在你的白名單內。")
  }
}

// ── 檢視模型 ────────────────────────────────────────────────────────────────

export function changesFromProbe(probe: ReprobeInfo | null, view: Pick<ApprovalView, 'kind' | 'endpointUrl'>): ReviewChanges {
  if (!probe) return { price: null, endpoint: null, payTo: null, provider: null, mode: null }
  return {
    price: probe.priceChanged ? { from: probe.previousPrice, to: probe.price } : null,
    endpoint: view.kind === 'settle402' && probe.endpointChanged ? { from: probe.previousEndpoint ?? '', to: probe.provider?.endpointUrl ?? view.endpointUrl } : null,
    payTo: view.kind === 'exact' && probe.payToChanged ? { from: probe.previousPayTo ?? '', to: probe.payTo ?? '' } : null,
    provider: null,
    mode: null,
  }
}

/** 需要擁有者勾選的確認項目：改變過、供應商警示、收款方警示 */
export function requiredAcksOf(model: Pick<ReviewModel, 'hasChanges' | 'provider' | 'payee'>): AckKey[] {
  const acks: AckKey[] = []
  if (model.hasChanges) acks.push('changes')
  if (model.provider?.findings.some((f) => f.ack === 'provider')) acks.push('provider')
  if (model.payee && model.payee.finding.ack === 'payee') acks.push('payee')
  return acks
}

export function buildReview(input: {
  view: ApprovalView
  probe: ReprobeInfo | null
  changes?: ReviewChanges
  provider: ProviderAssessment | null
  payee: PayeeAssessment | null
  balance: bigint | null
}): ReviewModel {
  const changes = input.changes ?? changesFromProbe(input.probe, input.view)
  const hasChanges = changes.price !== null || changes.endpoint !== null || changes.payTo !== null || (changes.provider ?? null) !== null || (changes.mode ?? null) !== null
  const partial = { hasChanges, provider: input.provider, payee: input.payee }
  return {
    kind: input.view.kind,
    probe: input.probe,
    changes,
    hasChanges,
    provider: input.provider,
    payee: input.payee,
    cap: input.view.kind === 'exact' ? { strict: true, min: BigInt(input.view.pricePerCall), max: BigInt(input.view.pricePerCall), chosen: BigInt(input.view.pricePerCall) } : capRange(input.view),
    balance: input.balance,
    requiredAcks: requiredAcksOf(partial),
    blockers: input.provider ? input.provider.findings.filter((f) => f.blocking) : [],
    subject: snapshotOf(input.view),
  }
}

// ── 這個瀏覽器現在能不能處理這個請求 ─────────────────────────────────────────

export type StartBlockReason = 'terminal' | 'executing' | 'expired' | 'other_device' | 'stuck_prepared' | 'stuck_issued'
export type StartAvailability = { can: true } | { can: false; reason: StartBlockReason }

/**
 * 依請求狀態與鎖定，判斷這個瀏覽器能不能開始（或接續）處理。
 * 簽名、prepare 的結果只在記憶體：settle402 一旦 prepare 之後頁面中斷，這個請求無法在原瀏覽器接續
 * （Gateway 的 prepare 不能重新取得；伺服器也不會讓同一個請求換一張憑證）。要等 Gateway 取消那張 prepare，
 * 拒絕這個請求，讓 Claude 重新提出。exact 在取得 typed data 之後仍可接續（伺服器在授權期限內回同一份）。
 */
export function startAvailability(view: ApprovalView, nowMs: number): StartAvailability {
  if (isTerminalStatus(view.status)) return { can: false, reason: 'terminal' }
  if (view.status === 'EXECUTING') return { can: false, reason: 'executing' }
  if (secondsRemaining(view, nowMs) <= 0 && view.status !== 'CREDENTIAL_ISSUED') return { can: false, reason: 'expired' }
  const heldByMe = view.lock?.heldByThisDevice === true
  const lockFree = !view.lock || view.lock.expired
  if (view.status === 'PENDING') return { can: true }
  if (view.status === 'DEVICE_LOCKED') return heldByMe || lockFree ? { can: true } : { can: false, reason: 'other_device' }
  if (view.status === 'PREPARED') {
    if (view.kind === 'exact') return heldByMe || lockFree ? { can: true } : { can: false, reason: 'other_device' }
    return heldByMe ? { can: false, reason: 'stuck_prepared' } : lockFree ? { can: true } : { can: false, reason: 'other_device' }
  }
  // CREDENTIAL_ISSUED：憑證已簽發，簽名與憑證只在簽發的那個瀏覽器記憶體裡
  return heldByMe ? { can: false, reason: 'stuck_issued' } : { can: false, reason: 'other_device' }
}

// ── typed data 與授權的核對 ─────────────────────────────────────────────────

export interface ExactAuthorization {
  from: string
  to: string
  value: string
  validAfter: string
  validBefore: string
  nonce: string
}

export type ExactProblemCode =
  | 'malformed'
  | 'wrong_type'
  | 'domain_mismatch'
  | 'from_mismatch'
  | 'to_mismatch'
  | 'value_mismatch'
  | 'window_invalid'

function decimalOf(v: unknown): string | null {
  if (typeof v === 'string' && DECIMAL_RE.test(v)) return v
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v)
  if (typeof v === 'bigint' && v >= ZERO) return v.toString()
  return null
}

/**
 * 核對代理服務給的 EIP-3009 typed data（規劃 3.3）：付款人是擁有者、收款人與金額就是擁有者確認的、
 * domain 是部署鏈上的 USDC、有效期短而且還沒過期。只檢查內容；欄位定義由 guardTypedData 檢查。
 * 通過時回傳要簽的 message（全部是十進位字串與小寫 nonce），簽名一律以它重建 typed data，不直接轉手代理服務給的物件。
 */
export function checkExactTypedData(
  typedData: { domain: Record<string, unknown>; types?: unknown; primaryType: string; message: Record<string, unknown> } | null | undefined,
  expect: { owner: string; payTo: string; amount: bigint; chainId: number; usdc: string; nowSec: number },
): { ok: true; authorization: ExactAuthorization; domain: { name: string; version: string; chainId: number; verifyingContract: string } } | { ok: false; code: ExactProblemCode } {
  const fail = (code: ExactProblemCode) => ({ ok: false as const, code })
  if (!typedData || typeof typedData !== 'object') return fail('malformed')
  if (typedData.primaryType !== 'TransferWithAuthorization') return fail('wrong_type')
  const d = typedData.domain
  const m = typedData.message
  if (!d || typeof d !== 'object' || !m || typeof m !== 'object') return fail('malformed')
  if (typeof d.name !== 'string' || typeof d.version !== 'string' || typeof d.verifyingContract !== 'string') return fail('domain_mismatch')
  if (d.chainId !== expect.chainId) return fail('domain_mismatch')
  if (!sameAddress(d.verifyingContract, expect.usdc)) return fail('domain_mismatch')

  if (typeof m.from !== 'string' || !sameAddress(m.from, expect.owner)) return fail('from_mismatch')
  if (typeof m.to !== 'string' || !sameAddress(m.to, expect.payTo)) return fail('to_mismatch')
  const value = decimalOf(m.value)
  if (value === null || BigInt(value) !== expect.amount) return fail('value_mismatch')
  const validAfter = decimalOf(m.validAfter)
  const validBefore = decimalOf(m.validBefore)
  if (validAfter === null || validBefore === null) return fail('window_invalid')
  const now = BigInt(Math.floor(expect.nowSec))
  if (BigInt(validAfter) > now + BigInt(EXACT_VALID_AFTER_SLACK_SEC)) return fail('window_invalid')
  if (BigInt(validBefore) < now + BigInt(EXACT_MIN_REMAINING_SEC) || BigInt(validBefore) > now + BigInt(EXACT_MAX_VALIDITY_SEC)) return fail('window_invalid')
  if (typeof m.nonce !== 'string' || !BYTES32_RE.test(m.nonce)) return fail('malformed')
  return {
    ok: true,
    authorization: { from: m.from, to: m.to, value, validAfter, validBefore, nonce: m.nonce.toLowerCase() },
    domain: { name: d.name, version: d.version, chainId: d.chainId as number, verifyingContract: d.verifyingContract },
  }
}

// ── 流程中的問題（顯示給使用者的句子）────────────────────────────────────────

/** 流程自己判斷的問題（不是 HTTP 錯誤）。retryable：原地重試有機會成功 */
export class FlowProblem extends Error {
  readonly code: string
  readonly params: string[]
  readonly retryable: boolean
  constructor(code: string, params: (string | number)[] = [], retryable = false) {
    super(code)
    this.name = 'FlowProblem'
    this.code = code
    this.params = params.map(String)
    this.retryable = retryable
  }
}

function lockProblemMessage(code: LockAuthorizationProblemCode): string {
  switch (code) {
    case 'user_mismatch':
      return t("Gateway 回傳的授權，使用者不是你的錢包。沒有簽名。")
    case 'provider_mismatch':
      return t("Gateway 回傳的授權，供應商與你核准的不同。沒有簽名。")
    case 'max_cap_mismatch':
      return t("Gateway 回傳的授權，圈存上限與你核准的不同。沒有簽名。")
    case 'chain_mismatch':
      return t("Gateway 回傳的授權，鏈不是部署鏈。沒有簽名。")
    case 'macaroon_id_mismatch':
      return t("Gateway 回傳的授權，憑證編號與它配發的不符。沒有簽名。")
    case 'expires_too_late':
      return t("Gateway 回傳的授權，有效期比你要求的長。沒有簽名。")
    case 'expires_too_early':
      return t("Gateway 回傳的授權，有效期比你要求的短或所剩無幾。沒有簽名。")
    case 'invalid_expectation':
      return t("無法核對授權的有效期（缺少 Gateway 的時間）。沒有簽名。")
    default:
      return t("Gateway 回傳的授權格式不對。沒有簽名。")
  }
}

function grantProblemMessage(code: SessionKeyProblemCode): string {
  switch (code) {
    case 'wrong_credential':
      return t("會話授權綁定的不是這張憑證。沒有簽名。")
    case 'invalid_session_key':
      return t("代理服務給的會話金鑰地址不合法。沒有簽名。")
    case 'expires_after_credential':
      return t("會話授權的期限晚於憑證的期限。沒有簽名。")
    case 'expired':
      return t("會話授權已經過期。沒有簽名。")
    default:
      return t("會話授權的格式不對。沒有簽名。")
  }
}

function exactProblemMessage(code: ExactProblemCode): string {
  switch (code) {
    case 'wrong_type':
      return t("代理服務給的簽名內容不是 USDC 轉帳授權。沒有簽名。")
    case 'domain_mismatch':
      return t("代理服務給的 USDC domain（鏈或合約）與部署不符。沒有簽名。")
    case 'from_mismatch':
      return t("授權的付款人不是你的錢包。沒有簽名。")
    case 'to_mismatch':
      return t("授權的收款地址與你確認的不同。沒有簽名。")
    case 'value_mismatch':
      return t("授權的金額與你確認的不同。沒有簽名。")
    case 'window_invalid':
      return t("授權的有效期不合理（太長或已過期）。沒有簽名。")
    default:
      return t("代理服務給的簽名內容格式不對。沒有簽名。")
  }
}

/** FlowProblem 的說明。code 的前綴決定來源：lock_／grant_／exact_ 對應各自的核對函式 */
export function problemMessage(p: FlowProblem): string {
  const { code, params } = p
  if (code.startsWith('lock_')) return lockProblemMessage(code.slice(5) as LockAuthorizationProblemCode)
  if (code.startsWith('grant_')) return grantProblemMessage(code.slice(6) as SessionKeyProblemCode)
  if (code.startsWith('exact_')) return exactProblemMessage(code.slice(6) as ExactProblemCode)
  switch (code) {
    case 'ack_required':
      return t("請先勾選上面的確認項目。")
    case 'blocked':
      return t("供應商核對沒有通過，不能核准。")
    case 'cap_invalid':
      return t("圈存上限不在允許的範圍內。")
    case 'insufficient_balance':
      return t("Vault 可動用餘額（{0} USDC）不足以圈存 {1} USDC。請先入金或調低上限。", params[0] ?? '?', params[1] ?? '?')
    case 'wallet_mismatch':
      return t("目前的錢包帳戶不是登入的擁有者，請切換回來。")
    case 'no_pin':
      return t("這個網站沒有釘選部署位址，不能簽代理付款。")
    case 'prepare_expired':
      return t("憑證已逾時，不能再簽。請拒絕這個請求，讓 Claude 重新發起。")
    case 'credential_mismatch':
      return t("簽發的憑證與你簽的授權不符，沒有交付。圈存到期後釋放。")
    case 'session_key_mismatch':
      return t("會話金鑰資料不符，沒有簽名。")
    case 'credential_expiring':
      return t("憑證剩餘有效期太短，沒有簽名。圈存到期後釋放。")
    case 'signature_mismatch':
      return t("簽名不是目前帳戶簽的，沒有送出。")
    case 'invalid_state':
      return t("請求目前的狀態（{0}）不能處理，請重新整理。", params[0] ?? '?')
    case 'view_changed':
      return t("請求內容與你核准的不同，沒有再簽名或交付。請拒絕它，讓 Claude 重新發起。")
    case 'unknown_failure':
      return t("流程中斷了。")
    default:
      return t("流程在 {0} 停止了。", code)
  }
}

// ── 依賴與狀態機 ────────────────────────────────────────────────────────────

/** 要簽的 EIP-712 內容（已通過 guardTypedData）。欄位型別放寬成 object，因為 viem 的 const 型別與一般物件都要能傳 */
export interface TypedDataRequest {
  domain: object
  types: object
  primaryType: string
  message: object
}

export interface ApprovalSigner {
  /** 簽名的帳戶；必須是登入代理服務的擁有者 */
  account: string
  signTypedData(typed: TypedDataRequest): Promise<string>
}

export interface ApprovalGatewayApi {
  prepare(args: { userAddress: string; providerAddress: string; maxCapAmount: string; ttlSeconds: number; chainId: number }): Promise<PreparedAuthorization>
  issue(args: { lockAuthorization: Record<string, string>; userSignature: string }): Promise<IssuedCredential>
  /** Gateway 的目前時間（Unix 秒） */
  serverNowSec(): Promise<number>
  /** 可動用餘額（最小單位）；讀不到回傳 null */
  availableBalance(owner: string): Promise<bigint | null>
}

export interface ApprovalChainApi {
  readProvider(address: string): Promise<OnchainProvider>
  /** 部署鏈上的 USDC 與它的 DOMAIN_SEPARATOR（鏈上讀取，不採用 Gateway 或代理服務的值） */
  readUsdc(): Promise<{ usdc: string; domainSeparator: string }>
}

export interface ApprovalDeps {
  service: ApprovalsApi
  gateway: ApprovalGatewayApi
  chain: ApprovalChainApi
  /** 取得可簽名的錢包（呼叫時才請錢包切到部署鏈、確認是 EOA）；只在真的要簽名時才呼叫 */
  getSigner(): Promise<ApprovalSigner>
  /** 登入代理服務的擁有者（EIP-55） */
  owner: string
  deviceId: string
  /** 建置時釘選的部署；沒有時不能簽 */
  pin: PinnedDeployment | null
  /** 擁有者目前的白名單；載入中或載入失敗時給空陣列（照常要求確認）。每次組 review 時才讀。 */
  getAllowlist(): readonly AllowlistEntry[]
  /**
   * 最後一個簽名完成之後（例如登出 Privy）；錯誤會被忽略。之後的交付與輪詢不再需要錢包。
   * flowContinues：true 表示交付（exact 是送出）剛完成、流程還要輪詢結果；false 表示流程已經停下（失敗、取消、完成、離開頁面）。
   * 呼叫端可據此決定是否暫時保留代理服務的登入（只在流程繼續時保留，見 useApprovalController）。
   */
  afterSigning?(info: { flowContinues: boolean }): void | Promise<void>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  ttlSeconds?: number
  pollIntervalMs?: number
  pollTimeoutMs?: number
}

interface ExactRun {
  authorization: ExactAuthorization
  domain: { name: string; version: string; chainId: number; verifyingContract: string }
  usdc: string
  signature?: string
}

/** 接續用的執行內容：只存在記憶體；每個欄位都是已完成步驟的產物，重試時不重做 */
interface RunContext {
  /** 核准時釘住的請求內容；簽名只用它 */
  req?: RequestSnapshot
  cap?: bigint
  prep?: PreparedAuthorization
  markedPrepared?: boolean
  checkedPrepare?: boolean
  signature?: string
  issued?: IssuedCredential
  sessionKey?: string
  grantSignature?: string
  delivered?: boolean
  exact?: ExactRun
  submitted?: boolean
}

class StepFailure extends Error {
  readonly step: StepKey
  readonly origin: unknown
  constructor(step: StepKey, origin: unknown) {
    super(`step ${step} failed`)
    this.name = 'StepFailure'
    this.step = step
    this.origin = origin
  }
}

type Changed = NonNullable<ReturnType<typeof parseRequirementsChanged>>

/** requirements_changed：不是失敗，回到 review 讓擁有者確認新的條件 */
class RequirementsChangedSignal extends Error {
  readonly changed: Changed
  constructor(changed: Changed) {
    super('requirements_changed')
    this.name = 'RequirementsChangedSignal'
    this.changed = changed
  }
}

/** 核准之後代理服務回傳的檢視和快照不同：不是失敗，回到 review 重新確認新的內容 */
class ViewDriftSignal extends Error {
  readonly view: ApprovalView
  readonly changes: ReviewChanges
  constructor(view: ApprovalView, changes: ReviewChanges) {
    super('view_changed')
    this.name = 'ViewDriftSignal'
    this.view = view
    this.changes = changes
  }
}

/** 畫面已經離開（元件卸載）：流程在下一個檢查點停下，不再送出任何請求 */
class FlowDisposedError extends Error {
  constructor() {
    super('flow disposed')
    this.name = 'FlowDisposedError'
  }
}

/** 失敗之後可以「重新開始」的步驟：都還在 prepare 之前，請求仍由這個瀏覽器鎖定 */
export const RESTARTABLE_STEPS: StepKey[] = ['lock', 'reprobe', 'chain', 'payee', 'balance']

export function isRestartableFailure(failure: Pick<FlowFailure, 'retryable' | 'step'> | null): boolean {
  return failure !== null && !failure.retryable && failure.step !== null && RESTARTABLE_STEPS.includes(failure.step)
}

const sameField = (a: string | null, b: string | null): boolean => {
  if (a === null || b === null) return a === b
  return isAddress(a, { strict: false }) && isAddress(b, { strict: false }) ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** 檢視與快照比對：回傳不同之處；id 或種類不同回傳 'identity'（不是條件改變，是換成了另一個請求） */
function driftOf(snap: RequestSnapshot, view: ApprovalView): ReviewChanges | 'identity' | null {
  if (view.id !== snap.id || view.kind !== snap.kind) return 'identity'
  const price = BigInt(view.pricePerCall)
  const changes: ReviewChanges = {
    price: price !== snap.price ? { from: snap.price.toString(), to: view.pricePerCall } : null,
    endpoint: view.endpointUrl !== snap.endpointUrl ? { from: snap.endpointUrl, to: view.endpointUrl } : null,
    payTo: !sameField(view.payTo, snap.payTo) ? { from: snap.payTo ?? '', to: view.payTo ?? '' } : null,
    provider: !sameField(view.provider, snap.provider) ? { from: snap.provider ?? '', to: view.provider ?? '' } : null,
    mode: view.strict !== snap.strict ? { from: snap.strict, to: view.strict } : null,
  }
  return changes.price || changes.endpoint || changes.payTo || changes.provider || changes.mode ? changes : null
}

function causeChain(error: unknown): unknown[] {
  const out: unknown[] = []
  let current: unknown = error
  for (let i = 0; i < 6 && current; i++) {
    out.push(current)
    current = (current as { cause?: unknown }).cause
  }
  return out
}

/** 已在執行或已結束：重送 deliver／submit 時，伺服器回 invalid_state 且請求已經往前走，視為已交付 */
function alreadyDelivered(error: unknown): boolean {
  if (!(error instanceof ApprovalApiError) || error.code !== 'invalid_state') return false
  const status = error.details.status
  return status === 'EXECUTING' || status === 'DONE' || status === 'FAILED' || status === 'UNKNOWN'
}

function isTransientGatewayError(error: unknown): boolean {
  if (!isApiError(error)) return false
  return error.kind === 'network' || error.kind === 'timeout' || error.status === 429 || (error.status ?? 0) >= 500
}

const SIGN_STEPS: StepKey[] = ['sign_lock', 'sign_session', 'sign']

function initialSteps(kind: ApprovalView['kind']): FlowStep[] {
  return (kind === 'exact' ? EXACT_STEPS : SETTLE_STEPS).map((key) => ({ key, state: 'pending' as StepState, detail: null }))
}

export function initialFlowState(view: ApprovalView): FlowState {
  return {
    phase: 'idle',
    view,
    steps: initialSteps(view.kind),
    review: null,
    acks: noAcks(),
    failure: null,
    serverOffsetMs: null,
    prepareDeadlineSec: null,
    pollTimedOut: false,
    warning: null,
    signingDone: false,
  }
}

export class ApprovalFlow {
  private state: FlowState
  private deps: ApprovalDeps
  private listeners = new Set<() => void>()
  private busy = false
  private run: RunContext = {}
  /** 有簽名請求送到錢包、之後還沒呼叫過 afterSigning（登出 Privy）：流程停下來時要補做 */
  private sigRequested = false
  /** 畫面已離開：下一個檢查點停下，不再送出請求 */
  private disposed = false

  constructor(deps: ApprovalDeps, view: ApprovalView) {
    this.deps = deps
    this.state = initialFlowState(view)
  }

  getState = (): FlowState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 換上新的依賴（錢包、清單隨畫面更新；進行中的流程下一次取用時生效） */
  updateDeps(deps: ApprovalDeps): void {
    this.deps = deps
  }

  /** 元件掛載（React StrictMode 會先卸載再掛載一次：重新掛載就取消先前的 dispose） */
  attach(): void {
    this.disposed = false
  }

  /**
   * 元件卸載：進行中的流程在下一個檢查點停下（不再送出任何請求），而且若簽名請求過，補做 afterSigning（登出 Privy）。
   * 簽名與憑證只在記憶體，離開頁面就不能接續（見 startBlockMessage）。
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    void this.releaseWallet()
  }

  private checkLive(): void {
    if (this.disposed) throw new FlowDisposedError()
  }

  /** 正在進行一個操作（鎖定、簽名、送出、輪詢…）；這時不能再開始別的操作，也不能拒絕 */
  get isBusy(): boolean {
    return this.busy
  }

  private nowMs(): number {
    return (this.deps.now ?? Date.now)()
  }

  private sleep(ms: number): Promise<void> {
    const sleeper = this.deps.sleep ?? ((n: number) => new Promise<void>((resolve) => setTimeout(resolve, n)))
    return sleeper(ms)
  }

  /** Gateway 時間的估計值（Unix 秒）：本機時鐘加上 prepare 時量到的偏差 */
  private serverNowSec(): number {
    return Math.floor((this.nowMs() + (this.state.serverOffsetMs ?? 0)) / 1000)
  }

  private set(patch: Partial<FlowState>): void {
    this.state = { ...this.state, ...patch }
    Array.from(this.listeners).forEach((l) => l())
  }

  private setView(view: ApprovalView): void {
    this.set({ view })
  }

  private markStep(key: StepKey, state: StepState, detail: string | null = null): void {
    this.set({ steps: this.state.steps.map((s) => (s.key === key ? { ...s, state, detail } : s)) })
  }

  private async step<T>(key: StepKey, fn: () => Promise<T>): Promise<T> {
    this.checkLive()
    this.markStep(key, 'active')
    try {
      const out = await fn()
      this.checkLive()
      this.markStep(key, 'done')
      return out
    } catch (error) {
      if (error instanceof RequirementsChangedSignal || error instanceof ViewDriftSignal || error instanceof FlowDisposedError) throw error
      this.markStep(key, 'failed')
      throw new StepFailure(key, error)
    }
  }

  // ── 失敗的整理 ────────────────────────────────────────────────────────────

  private failureOf(error: unknown): FlowFailure {
    const step = error instanceof StepFailure ? error.step : null
    const origin = error instanceof StepFailure ? error.origin : error
    const cancelled = causeChain(origin).some(isUserRejection)
    let message: string
    let code: string | null = null
    let retryable = false
    if (origin instanceof FlowProblem) {
      message = problemMessage(origin)
      code = origin.code
      retryable = origin.retryable
    } else if (origin instanceof AgentServiceError) {
      message = describeApprovalError(origin)
      code = origin.code ?? origin.kind
      // 登入到期：重新登入之後可以從原地接續（簽名、憑證都還在記憶體）
      retryable = isTransientApprovalError(origin) || origin.kind === 'unauthorized'
    } else if (isApiError(origin)) {
      message = flowErrorMessage(origin)
      code = origin.code === null ? origin.kind : String(origin.code)
      retryable = isTransientGatewayError(origin)
    } else {
      message = flowErrorMessage(origin)
      // 簽名步驟的其他錯誤（錢包、Privy 的 MFA 驗證失敗…）可以再試一次簽名；其他步驟不明的錯誤不自動當作可重試
      retryable = step !== null && SIGN_STEPS.includes(step)
    }
    if (cancelled) retryable = true
    return { step, message, code, cancelled, retryable, needsSigner: false }
  }

  /** 按「重試」（接續）或「重新開始」之後，還有沒有簽名要向錢包取 */
  private signaturesRemaining(): boolean {
    const run = this.run
    if (run.cap === undefined) return false
    if (this.state.view.kind === 'exact') return !run.exact?.signature
    return !run.grantSignature
  }

  private async fail(error: unknown): Promise<void> {
    if (error instanceof FlowDisposedError || this.disposed) {
      await this.releaseWallet()
      return
    }
    const base = this.failureOf(error)
    const resumes = base.retryable && this.run.cap !== undefined && this.state.review !== null
    const failure: FlowFailure = { ...base, needsSigner: resumes && this.signaturesRemaining() }
    this.set({ phase: 'failed', failure })
    // 流程停了：簽名請求過就登出 Privy（清掉 15 分鐘免再驗證）。之後重試若又要簽名，會需要重新登入
    await this.releaseWallet()
    // 不能重試的失敗，伺服器端的請求多半已經是 FAILED：同步一次，畫面顯示真實的狀態
    if (!failure.retryable) await this.syncQuietly()
  }

  private async syncQuietly(): Promise<void> {
    try {
      this.setView(await this.deps.service.get(this.state.view.id, this.deps.deviceId))
    } catch {
      /* 同步失敗不影響已經顯示的錯誤 */
    }
  }

  // ── 開始：鎖定、重新探測、核對 ────────────────────────────────────────────

  /** 鎖定給這個瀏覽器、重新探測價格與端點（或收款方）、讀鏈核對供應商，然後進入 review。可以從 review 或失敗重新開始。 */
  async begin(): Promise<void> {
    if (this.busy) return
    const phase = this.state.phase
    if (phase !== 'idle' && phase !== 'review' && phase !== 'failed') return
    this.busy = true
    this.run = {}
    this.set({
      phase: 'starting',
      failure: null,
      review: null,
      acks: noAcks(),
      steps: initialSteps(this.state.view.kind),
      prepareDeadlineSec: null,
      pollTimedOut: false,
      signingDone: false,
    })
    try {
      const { service, deviceId } = this.deps
      let view = await this.step('lock', () => service.lock(this.state.view.id, deviceId))
      this.setView(view)
      const resumable = view.status === 'DEVICE_LOCKED' || (view.kind === 'exact' && view.status === 'PREPARED')
      if (!resumable) throw new StepFailure('lock', new FlowProblem('invalid_state', [view.status]))
      let probe: ReprobeInfo | null = null
      if (view.status === 'DEVICE_LOCKED') {
        const current = view
        const out = await this.step('reprobe', () => service.reprobe(current.id, deviceId))
        view = out.view
        probe = out.probe
        this.setView(view)
      } else {
        this.markStep('reprobe', 'skipped')
      }
      const review = await this.assemble(view, probe, null)
      this.checkLive()
      this.set({ phase: 'review', review })
    } catch (error) {
      await this.fail(error)
    } finally {
      this.busy = false
    }
  }

  /** 讀鏈（settle402）或標出收款方（exact），組出 review。changes 有給時（requirements_changed）取代 probe 算出的。 */
  private async assemble(view: ApprovalView, probe: ReprobeInfo | null, changes: ReviewChanges | null): Promise<ReviewModel> {
    let provider: ProviderAssessment | null = null
    let payee: PayeeAssessment | null = null
    let balance: bigint | null = null
    if (view.kind === 'settle402') {
      provider = await this.step('chain', async () => {
        let onchain: OnchainProvider | null = null
        if (view.provider) {
          try {
            onchain = await this.deps.chain.readProvider(view.provider)
          } catch {
            onchain = null
          }
        }
        return assessProvider({ view, onchain, nowSec: Math.floor(this.nowMs() / 1000), allowlist: this.deps.getAllowlist() })
      })
      try {
        balance = await this.deps.gateway.availableBalance(this.deps.owner)
      } catch {
        balance = null
      }
    } else {
      payee = await this.step('payee', async () => assessPayee({ endpointUrl: view.endpointUrl, payTo: view.payTo, allowlist: this.deps.getAllowlist() }))
    }
    return buildReview({ view, probe, changes: changes ?? undefined, provider, payee, balance })
  }

  // ── review 的操作 ─────────────────────────────────────────────────────────

  setAck(key: AckKey, value: boolean): void {
    if (this.state.phase !== 'review' && this.state.phase !== 'failed') return
    this.set({ acks: { ...this.state.acks, [key]: value } })
  }

  /** 非嚴格模式調整圈存上限；回傳是否接受（嚴格模式與超出範圍都不接受，狀態不變） */
  setCap(requested: bigint): boolean {
    const review = this.state.review
    if (!review || this.state.phase !== 'review') return false
    const chosen = chooseCap(review.cap, requested)
    if (!chosen.ok) return false
    this.set({ review: { ...review, cap: { ...review.cap, chosen: chosen.cap } } })
    return true
  }

  // ── 核准：簽名、簽發、交付、輪詢 ──────────────────────────────────────────

  /** 失敗後的「重試」：已經簽過名、prepare 過就從原地接續；還沒的話重新開始（重新鎖定與探測） */
  async retry(): Promise<void> {
    if (this.state.phase !== 'failed') return
    const failure = this.state.failure
    if (failure === null) return
    // 可重試：簽名、prepare 都在記憶體就從原地接續；還沒開始簽名的失敗（鎖定、探測）重新開始
    if (failure.retryable) {
      if (this.run.cap !== undefined && this.state.review) await this.approve()
      else await this.begin()
      return
    }
    // 不可重試但還在 prepare 之前（餘額不足、被另一個裝置鎖住…）：回到 review 重新確認，不再沿用舊的 review
    if (isRestartableFailure(failure)) await this.begin()
  }

  /**
   * 核准並執行。從 review 開始；失敗後（failure.retryable）再呼叫就從失敗的那一步接續，
   * 已完成的 prepare、簽名、憑證不會重做。
   */
  async approve(): Promise<void> {
    if (this.busy) return
    const { phase, review, failure } = this.state
    if (!review) return
    const resuming = phase === 'failed' && failure !== null && failure.retryable && this.run.cap !== undefined
    if (phase !== 'review' && !resuming) return
    this.busy = true
    try {
      if (phase === 'review') {
        const problem = this.preflight(review)
        if (problem) {
          // 還在 review：留在原地，顯示為什麼不能核准
          this.set({ failure: { step: null, message: problemMessage(problem), code: problem.code, cancelled: false, retryable: false, needsSigner: false } })
          return
        }
        // 此刻起簽名只用這份快照（擁有者看過、確認過的內容）；之後代理服務回傳的檢視不再被採用
        this.run = { cap: review.cap.chosen, req: review.subject }
        this.sigRequested = false
      }
      this.set({ phase: 'running', failure: null })
      try {
        if (review.kind === 'settle402') await this.runSettle()
        else await this.runExact()
        await this.pollToEnd()
        this.checkLive()
        this.set({ phase: 'finished' })
        await this.releaseWallet()
      } catch (error) {
        if (error instanceof RequirementsChangedSignal || error instanceof ViewDriftSignal) {
          try {
            if (error instanceof RequirementsChangedSignal) await this.backToReview(error.changed)
            else await this.reviewAgain(error.view, error.changes)
          } catch (inner) {
            await this.fail(inner)
          }
        } else {
          await this.fail(error)
        }
      }
    } finally {
      this.busy = false
    }
  }

  /** 簽名前的最後把關：有釘選的部署、沒有 blocker、確認項目都勾了、圈存上限合規 */
  private preflight(review: ReviewModel): FlowProblem | null {
    if (!this.deps.pin) return new FlowProblem('no_pin')
    if (review.blockers.length > 0) return new FlowProblem('blocked')
    if (review.requiredAcks.some((key) => !this.state.acks[key])) return new FlowProblem('ack_required')
    if (!chooseCap(review.cap, review.cap.chosen).ok) return new FlowProblem('cap_invalid')
    return null
  }

  private async signer(): Promise<ApprovalSigner> {
    const signer = await this.deps.getSigner()
    this.checkLive()
    if (!sameAddress(signer.account, this.deps.owner)) throw new FlowProblem('wallet_mismatch')
    return signer
  }

  /** 簽名請求即將送到錢包（即使之後使用者取消、錢包出錯也算）：流程之後停下來時要登出 Privy */
  private markSignatureRequested(): void {
    this.sigRequested = true
  }

  /** 最後一個簽名完成：之後不再需要錢包，但要等交付（exact 是送出）完成才登出（releaseWallet），見檔頭的安全規則 */
  private markSigningDone(): void {
    if (!this.sigRequested) return
    this.set({ signingDone: true })
  }

  /**
   * 簽名請求過、流程停下來（簽完、失敗、取消、離開頁面）時呼叫 deps.afterSigning（例如登出 Privy，清掉 15 分鐘免再驗證）。
   * 每次簽名請求之後最多呼叫一次；之後若重試又要簽名，會再呼叫一次。
   */
  private async releaseWallet(flowContinues = false): Promise<void> {
    if (!this.sigRequested) return
    this.sigRequested = false
    try {
      // 頁面已離開（dispose）就不算繼續：卸載時取消標記的 effect 可能已經跑過，不能再留下標記
      await this.deps.afterSigning?.({ flowContinues: flowContinues && !this.disposed })
    } catch {
      /* 登出失敗不影響已簽好的流程 */
    }
  }

  /** 簽名後的自我檢查：錢包回傳的簽名真的是目前帳戶簽的 */
  private async verifySigner(typed: TypedDataRequest, signature: string): Promise<void> {
    let recovered: string
    try {
      recovered = await recoverTypedDataAddress({ ...typed, signature: signature as Hex } as unknown as Parameters<typeof recoverTypedDataAddress>[0])
    } catch {
      throw new FlowProblem('signature_mismatch')
    }
    if (!sameAddress(recovered, this.deps.owner)) throw new FlowProblem('signature_mismatch')
  }

  /** settle402-batch 的簽發流程（規劃 3.2 第 3～6 步） */
  private async runSettle(): Promise<void> {
    const run = this.run
    const { service, gateway, deviceId, owner } = this.deps
    // 供應商、價格、模式只取核准時釘住的快照，不讀 this.state.view（那份會被代理服務回傳的內容覆蓋）
    const req = run.req as RequestSnapshot
    const pin = this.deps.pin
    if (!pin) throw new FlowProblem('no_pin')
    const provider = req.provider
    if (!provider) throw new StepFailure('prepare', new FlowProblem('blocked'))
    const cap = run.cap as bigint
    this.checkLive()
    const chainId = pin.chainId
    const ttl = this.deps.ttlSeconds ?? DEFAULT_TTL_SECONDS
    // 錢包只在真的要簽名時才取用：最後一個簽名之後（例如已登出 Privy）的重試不需要它
    let signerCache: ApprovalSigner | null = null
    const getSigner = async (): Promise<ApprovalSigner> => (signerCache ??= await this.signer())

    if (!run.prep) {
      // 鎖定可能在閱讀期間快到期：先續期（同一個瀏覽器重複 lock 是冪等的）。已經 prepare 過就不需要
      let renewed: ApprovalView
      try {
        renewed = await service.lock(req.id, deviceId)
      } catch (error) {
        throw new StepFailure('balance', error)
      }
      this.adopt(renewed)
      await this.step('balance', async () => {
        const available = await gateway.availableBalance(owner)
        if (available !== null && available < cap) throw new FlowProblem('insufficient_balance', [usdcText(available), usdcText(cap)])
      })
    } else {
      this.markStep('balance', 'done')
    }

    // prepare：配發憑證、立即回填、核對授權
    await this.step('prepare', async () => {
      if (!run.prep) {
        run.prep = await gateway.prepare({ userAddress: owner, providerAddress: provider, maxCapAmount: cap.toString(), ttlSeconds: ttl, chainId })
        this.set({ prepareDeadlineSec: run.prep.prepareExpiresAt })
      }
      if (!run.markedPrepared) {
        // 拿到 macaroonId 立即回填：之後換裝置時，代理服務才知道要先確認這張已被取消
        this.adopt(await service.markPrepared(req.id, deviceId, run.prep.macaroonUuid))
        run.markedPrepared = true
      }
      if (!run.checkedPrepare) {
        const serverNow = await gateway.serverNowSec()
        this.set({ serverOffsetMs: serverNow * 1000 - this.nowMs() })
        const checked = checkLockAuthorization(
          run.prep.lockAuthorization,
          { user: owner, provider, maxCap: cap, chainId, ttlSeconds: ttl, macaroonUuid: run.prep.macaroonUuid },
          serverNow,
        )
        if (!checked.ok) throw new FlowProblem(`lock_${checked.code}`)
        // 圈存上限與請求的單次價格相符：不得低於單次價格；嚴格模式必須等於
        if (cap < req.price || (req.strict && cap !== req.price)) throw new FlowProblem('cap_invalid')
        run.checkedPrepare = true
      }
    })

    // 簽 LockAuthorization
    if (!run.signature) {
      await this.step('sign_lock', async () => {
        const prep = run.prep as PreparedAuthorization
        if (this.serverNowSec() >= prep.prepareExpiresAt) throw new FlowProblem('prepare_expired')
        const la = prep.lockAuthorization
        // 以釘選的部署重建要簽的內容；從 Gateway 只取它配發的 macaroonId、期限與 nonce（已通過 checkLockAuthorization）
        const typed = lockAuthorizationTypedData({ chainId, vault: pin.vault, user: owner, provider, macaroonId: la.macaroonId, maxCap: cap, expiresAt: la.expiresAt, nonce: la.nonce })
        const signer = await getSigner()
        this.markSignatureRequested()
        const signature = await signer.signTypedData(guardTypedData(typed, {}, this.deps.pin))
        await this.verifySigner(typed, signature)
        run.signature = signature
      })
    } else {
      this.markStep('sign_lock', 'done')
    }

    // 簽發
    if (!run.issued) {
      await this.step('issue', async () => {
        const prep = run.prep as PreparedAuthorization
        const issued = await gateway.issue({ lockAuthorization: prep.lockAuthorization, userSignature: run.signature as string })
        const la = prep.lockAuthorization
        const payload = issued.paymentPayload as { payload?: { authorization?: Record<string, unknown> } }
        const auth = payload.payload?.authorization
        const same = (a: unknown, b: unknown) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()
        // Gateway 簽發的憑證必須就是剛才簽的那一份（供應商、圈存上限、期限、nonce 都相同）；簽名本身由代理服務與供應商驗證
        const ok =
          issued.macaroonId === prep.macaroonUuid &&
          issued.macaroonIdHash === macaroonIdToBytes32(prep.macaroonUuid) &&
          la.macaroonId.toLowerCase() === issued.macaroonIdHash &&
          issued.expiresAt === Number(la.expiresAt) &&
          BigInt(issued.lockedAmount) === cap &&
          !!auth &&
          same(auth.user, owner) &&
          same(auth.provider, provider) &&
          same(auth.macaroonId, la.macaroonId) &&
          same(auth.maxCap, cap.toString()) &&
          same(auth.nonce, la.nonce) &&
          same(auth.expiresAt, la.expiresAt)
        if (!ok) throw new FlowProblem('credential_mismatch')
        run.issued = issued
        this.set({ prepareDeadlineSec: null })
      })
    } else {
      this.markStep('issue', 'done')
    }

    const issued = run.issued as IssuedCredential
    const hash = issued.macaroonIdHash

    // 會話金鑰地址與 SessionKey 授權
    if (!run.sessionKey) {
      await this.step('session_key', async () => {
        const sk = await service.issueSessionKey(req.id, deviceId, issued.macaroonId)
        if (sk.macaroonIdHash.toLowerCase() !== hash || !isAddress(sk.sessionKeyAddress, { strict: false })) throw new FlowProblem('session_key_mismatch')
        run.sessionKey = sk.sessionKeyAddress
      })
    } else {
      this.markStep('session_key', 'done')
    }
    if (!run.grantSignature) {
      await this.step('sign_session', async () => {
        const serverNow = this.serverNowSec()
        if (issued.expiresAt - serverNow < MIN_CREDENTIAL_REMAINING_SEC) throw new FlowProblem('credential_expiring')
        // 會話授權的期限就是憑證的期限（不得更晚）
        const grant = { macaroonId: hash, sessionKey: run.sessionKey as string, expiresAt: String(issued.expiresAt) }
        const checked = checkSessionKeyGrant(grant, { macaroonId: hash, expiresAt: issued.expiresAt }, serverNow)
        if (!checked.ok) throw new FlowProblem(`grant_${checked.code}`)
        const typed = sessionKeyTypedData({ chainId, vault: pin.vault, macaroonId: hash, sessionKey: grant.sessionKey, expiresAt: grant.expiresAt })
        const signer = await getSigner()
        this.markSignatureRequested()
        const signature = await signer.signTypedData(guardTypedData(typed, {}, this.deps.pin))
        await this.verifySigner(typed, signature)
        run.grantSignature = signature
      })
    } else {
      this.markStep('sign_session', 'done')
    }
    this.markSigningDone()

    // 交付
    if (!run.delivered) {
      await this.step('deliver', async () => {
        const body: DeliverBody = {
          macaroonId: issued.macaroonId,
          paymentPayload: issued.paymentPayload,
          grant: { grant: { macaroonId: hash, sessionKey: run.sessionKey as string, expiresAt: String(issued.expiresAt) }, signature: run.grantSignature as string },
          expiresAt: issued.expiresAt,
          maxCap: cap.toString(),
        }
        for (let attempt = 0; ; attempt++) {
          try {
            this.checkLive()
            this.setView(await service.deliver(req.id, deviceId, body))
            break
          } catch (error) {
            if (alreadyDelivered(error)) {
              await this.syncQuietly()
              break
            }
            // 暫時性（供應商或 RPC 暫時不通）：伺服器把請求退回可重試的狀態，短暫等待後自動重送，用完次數再交給使用者
            const delay = DELIVER_RETRY_DELAYS_MS[attempt]
            if (error instanceof ApprovalApiError && error.code === 'temporarily_unavailable' && delay !== undefined) {
              this.markStep('deliver', 'active', t("代理服務暫時無法完成，{0} 秒後自動重試", Math.round(delay / 1000)))
              await this.sleep(delay)
              this.checkLive()
              continue
            }
            throw error
          }
        }
        run.delivered = true
      })
    } else {
      this.markStep('deliver', 'done')
    }
    // 交付完成才登出 Privy（之後只剩輪詢結果，不再需要錢包）
    await this.releaseWallet(true)
  }

  /** exact 的流程（規劃 3.3） */
  private async runExact(): Promise<void> {
    const run = this.run
    const { service, gateway, deviceId, owner } = this.deps
    // 收款地址與金額只取核准時釘住的快照，不讀 this.state.view
    const req = run.req as RequestSnapshot
    const pin = this.deps.pin
    if (!pin) throw new FlowProblem('no_pin')
    const payTo = req.payTo
    if (!payTo) throw new StepFailure('typed_data', new FlowProblem('blocked'))
    const amount = req.price
    this.checkLive()

    if (!run.exact) {
      await this.step('typed_data', async () => {
        let resp
        try {
          resp = await service.exactTypedData(req.id, deviceId)
        } catch (error) {
          if (error instanceof ApprovalApiError && error.code === 'requirements_changed') {
            const changed = parseRequirementsChanged(error.details, this.nowMs())
            if (changed) throw new RequirementsChangedSignal(changed)
          }
          throw error
        }
        // 條件和你確認的不同：回到 review（伺服器多半已先回 requirements_changed，這裡是縱深防禦）
        if (!sameAddress(resp.payTo, payTo) || BigInt(resp.amount) !== amount) {
          throw new RequirementsChangedSignal({ view: resp.view, previous: { amount: amount.toString(), payTo }, current: { amount: resp.amount, payTo: resp.payTo } })
        }
        // 回傳的檢視與核准時的快照不同（供應商、收款地址、價格、端點、模式）：回到 review，不採用
        this.adopt(resp.view)
        // 鏈上的 USDC 與它的 DOMAIN_SEPARATOR：不採用代理服務給的 domain
        const chainUsdc = await this.deps.chain.readUsdc()
        // 授權的有效期以 Gateway 的時鐘為準（與 settle402 的 prepare 一致）；量不到才退回本機時鐘
        let nowSec = this.serverNowSec()
        try {
          const serverNow = await gateway.serverNowSec()
          this.set({ serverOffsetMs: serverNow * 1000 - this.nowMs() })
          nowSec = serverNow
        } catch {
          /* 沒有伺服器時間就用本機時鐘 */
        }
        const checked = checkExactTypedData(resp.typedData, { owner, payTo, amount, chainId: pin.chainId, usdc: chainUsdc.usdc, nowSec })
        if (!checked.ok) throw new FlowProblem(`exact_${checked.code}`)
        if (!usdcDomainMatches(checked.domain, chainUsdc.domainSeparator)) throw new FlowProblem('exact_domain_mismatch')
        run.exact = { authorization: checked.authorization, domain: checked.domain, usdc: chainUsdc.usdc }
      })
    } else {
      this.markStep('typed_data', 'done')
    }

    const exact = run.exact as ExactRun
    if (!exact.signature) {
      await this.step('sign', async () => {
        const a = exact.authorization
        if (BigInt(a.validBefore) <= BigInt(this.serverNowSec() + EXACT_MIN_REMAINING_SEC)) {
          // 授權快過期：下次重試時重新取得（伺服器在授權期限內回同一份，到期後發新的）
          run.exact = undefined
          throw new FlowProblem('exact_window_invalid', [], true)
        }
        const typed = transferWithAuthorizationTypedData({ usdcDomain: exact.domain, from: a.from, to: a.to, value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce })
        const signer = await this.signer()
        this.markSignatureRequested()
        const signature = await signer.signTypedData(guardTypedData(typed, { usdc: exact.usdc }, this.deps.pin))
        await this.verifySigner(typed, signature)
        exact.signature = signature
      })
    } else {
      this.markStep('sign', 'done')
    }
    this.markSigningDone()

    if (!run.submitted) {
      await this.step('submit', async () => {
        try {
          this.checkLive()
          this.setView(await service.exactSubmit(req.id, deviceId, { authorization: { ...exact.authorization }, signature: exact.signature as string }))
        } catch (error) {
          if (alreadyDelivered(error)) await this.syncQuietly()
          else {
            // 伺服器說授權不是它發出的那一份：捨棄這份簽名，下次重新取得並重簽
            if (error instanceof ApprovalApiError && error.code === 'authorization_mismatch') run.exact = undefined
            throw error
          }
        }
        run.submitted = true
      })
    } else {
      this.markStep('submit', 'done')
    }
    // 送出完成才登出 Privy（之後只剩輪詢結果）
    await this.releaseWallet(true)
  }

  /** requirements_changed：條件改變，回到 review，所有確認都要重新勾選 */
  private async backToReview(changed: Changed): Promise<void> {
    let view = changed.view
    if (!view) {
      try {
        view = await this.deps.service.get(this.state.view.id, this.deps.deviceId)
      } catch {
        view = this.state.view
      }
    }
    const changes: ReviewChanges = {
      price: changed.previous.amount !== changed.current.amount ? { from: changed.previous.amount, to: changed.current.amount } : null,
      endpoint: null,
      payTo: !sameAddress(changed.previous.payTo, changed.current.payTo) ? { from: changed.previous.payTo, to: changed.current.payTo } : null,
      provider: null,
      mode: null,
    }
    await this.reviewAgain(view, changes)
  }

  /**
   * 核准之後代理服務回傳的檢視與快照不同。簽名前（還沒 prepare、還沒取得授權）：回到 review，讓擁有者看新的內容並重新確認；
   * 已經 prepare 或取得授權之後：不能默默換內容，也不能回到 review 重來（請求已進入下一個階段），整個流程停下。
   * 換成另一個請求（id、種類不同）一律停下。
   */
  private adopt(view: ApprovalView): void {
    const snap = this.run.req
    if (!snap) {
      this.setView(view)
      return
    }
    const drift = driftOf(snap, view)
    if (drift === null) {
      this.setView(view)
      return
    }
    if (drift === 'identity' || this.run.prep || this.run.exact) throw new FlowProblem('view_changed')
    throw new ViewDriftSignal(view, drift)
  }

  /** 回到 review：丟掉這次的簽名與 prepare，所有確認都要重新勾選，供應商／收款方以新的內容重新核對 */
  private async reviewAgain(view: ApprovalView, changes: ReviewChanges): Promise<void> {
    this.run = {}
    await this.releaseWallet()
    this.setView(view)
    this.set({ steps: initialSteps(view.kind), acks: noAcks(), signingDone: false })
    this.markStep('lock', 'done')
    this.markStep('reprobe', 'done')
    // 伺服器回 409 時請求已經更新成新的條件並退回 DEVICE_LOCKED；收款方重新標出
    const review = await this.assemble(view, null, changes)
    this.set({ phase: 'review', review })
  }

  // ── 輪詢 ──────────────────────────────────────────────────────────────────

  /** 輪詢到 DONE／FAILED／UNKNOWN（或其他終態）。逾時不是失敗：pollTimedOut=true，請求可能還在執行。 */
  private async pollToEnd(): Promise<void> {
    const interval = this.deps.pollIntervalMs ?? POLL_INTERVAL_MS
    const deadline = this.nowMs() + (this.deps.pollTimeoutMs ?? POLL_TIMEOUT_MS)
    this.markStep('execute', 'active')
    this.set({ pollTimedOut: false })
    let errors = 0
    for (;;) {
      this.checkLive()
      if (isTerminalStatus(this.state.view.status)) {
        this.markStep('execute', this.state.view.status === 'DONE' ? 'done' : 'failed')
        return
      }
      if (this.nowMs() >= deadline) {
        this.set({ pollTimedOut: true })
        return
      }
      await this.sleep(interval)
      this.checkLive()
      try {
        this.setView(await this.deps.service.get(this.state.view.id, this.deps.deviceId))
        errors = 0
      } catch (error) {
        errors++
        if (!isTransientApprovalError(error) || errors >= POLL_MAX_CONSECUTIVE_ERRORS) throw new StepFailure('execute', error)
      }
    }
  }

  /** 重新整理這個請求（手動，或輪詢逾時之後再看一次，或回到頁面時請求還在執行）。還在執行就接著輪詢。 */
  async watch(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      this.setView(await this.deps.service.get(this.state.view.id, this.deps.deviceId))
      if (this.state.view.status === 'EXECUTING') {
        this.set({ phase: 'running', failure: null })
        await this.pollToEnd()
      }
      if (this.state.phase === 'running') this.set({ phase: 'finished' })
    } catch (error) {
      await this.fail(new StepFailure('execute', error))
    } finally {
      this.busy = false
    }
  }

  // ── 拒絕 ──────────────────────────────────────────────────────────────────

  /** 拒絕這個請求。正在簽名或送出時（busy）不能拒絕。 */
  async reject(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const out = await this.deps.service.reject(this.state.view.id)
      const view = out.view ?? (await this.deps.service.get(this.state.view.id, this.deps.deviceId))
      this.set({ view, phase: 'finished', warning: out.warning, failure: null })
    } catch (error) {
      await this.fail(error)
    } finally {
      this.busy = false
    }
  }
}

/** 請求狀態的白話標籤 */
export function statusLabel(status: ApprovalStatus): string {
  switch (status) {
    case 'PENDING':
      return t("等你處理")
    case 'DEVICE_LOCKED':
      return t("處理中（已鎖定給一個瀏覽器）")
    case 'PREPARED':
      return t("處理中（等待簽名）")
    case 'CREDENTIAL_ISSUED':
      return t("憑證已簽發，等待交付")
    case 'EXECUTING':
      return t("執行中")
    case 'DONE':
      return t("已完成")
    case 'FAILED':
      return t("失敗")
    case 'UNKNOWN':
      return t("結果不明")
    case 'EXPIRED':
      return t("已過期")
    case 'REJECTED':
      return t("已拒絕")
  }
}

/** 說明為什麼這個瀏覽器不能處理（startAvailability 的 reason） */
export function startBlockMessage(reason: StartBlockReason): string {
  switch (reason) {
    case 'terminal':
      return t("這個請求已結束。")
    case 'executing':
      return t("這個請求正在執行。")
    case 'expired':
      return t("這個請求已過期，請 Claude 重新發起。")
    case 'other_device':
      return t("另一台裝置正在處理這個請求。請在那台完成，或約 5 分鐘後再試。")
    case 'stuck_prepared':
      return t("處理中途頁面中斷，憑證無法取回。請拒絕這個請求，讓 Claude 重新發起。")
    case 'stuck_issued':
      return t("憑證已簽發但頁面中斷，無法接續。請拒絕這個請求，讓 Claude 重新發起。")
  }
}
