import { t, lazy } from '@/libs/i18n'
/**
 * 協議的純函式（規格 v3 §2～§4、§6、§13）：EIP-712 型別資料、Gasless nonce、爭議保證金、Exit 時程。
 * 不含 React 與網路請求，可直接以 node 測試；型別欄位順序必須與 Backend/src/core/eip712.js、Solidity 完全一致
 * （libs/__tests__/protocol.test.mjs 以後端的 ethers 實作交叉核對 digest）。
 * 金額一律以 BigInt（USDC 最小單位）計算。
 */
import { domainSeparator, encodeAbiParameters, keccak256, parseSignature, stringToBytes, type Hex } from 'viem'

type Address = `0x${string}`

// ── EIP-712：domain A（X402）────────────────────────────────────────────────

export function x402Domain(chainId: number, vault: string) {
  return { name: 'X402', version: '1', chainId, verifyingContract: vault as Address } as const
}

export const WITHDRAW_REQUEST_TYPES = {
  WithdrawRequest: [
    { name: 'account', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'timestamp', type: 'uint256' },
  ],
} as const

export const AUTH_QUERY_TYPES = {
  AuthQuery: [
    { name: 'account', type: 'address' },
    { name: 'macaroonId', type: 'string' },
    { name: 'timestamp', type: 'uint256' },
  ],
} as const

/** 出金申請（帳戶本人簽署）。Gateway 驗證後簽出 WithdrawProof；代送時 Vault 也驗證這份簽名（§13.3）。 */
export function withdrawRequestTypedData(args: { chainId: number; vault: string; account: string; amount: bigint; timestamp: number }) {
  return {
    domain: x402Domain(args.chainId, args.vault),
    types: WITHDRAW_REQUEST_TYPES,
    primaryType: 'WithdrawRequest' as const,
    message: { account: args.account as Address, amount: args.amount, timestamp: BigInt(args.timestamp) },
  }
}

/** 簽名查詢（結算證據）。macaroonId 是請求路徑上的 ID 字串；整批匯出為 "*"。 */
export function authQueryTypedData(args: { chainId: number; vault: string; account: string; macaroonId: string; timestamp: number }) {
  return {
    domain: x402Domain(args.chainId, args.vault),
    types: AUTH_QUERY_TYPES,
    primaryType: 'AuthQuery' as const,
    message: { account: args.account as Address, macaroonId: args.macaroonId, timestamp: BigInt(args.timestamp) },
  }
}

/**
 * Gateway 回報的 USDC 簽名 domain 能否重建鏈上的 DOMAIN_SEPARATOR。
 * name 或 version 錯誤時，簽出來的授權在鏈上會無效；與後端、SDK 做相同的核對，簽名前就擋下。
 */
export function usdcDomainMatches(
  domain: { name: string; version: string; chainId: number; verifyingContract: string },
  separator: string
): boolean {
  return domainSeparator({ domain: { ...domain, verifyingContract: domain.verifyingContract as Address } }).toLowerCase() === separator.toLowerCase()
}

// ── Gasless 入金（§13.2）──────────────────────────────────────────────────────

/** DepositRouter 的 nonce 標籤：前端自行計算，不採用 Gateway 回報的值（兩者不同即停止）。 */
export const DEPOSIT_TAG: Hex = keccak256(stringToBytes('x402.DepositRouter.depositWithAuthorization'))

export const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

/**
 * 與 DepositRouter.depositNonce 相同：
 * keccak256(abi.encode(DEPOSIT_TAG, chainId, router, beneficiary, fee, feeRecipient, salt))。
 * 代送者更改受益人、手續費或收款人時，Router 算出的 nonce 就不是使用者簽過的，USDC 會拒絕。
 */
export function depositRouterNonce(args: {
  chainId: number
  router: string
  beneficiary: string
  fee: bigint
  feeRecipient: string
  salt: string
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'bytes32' },
      ],
      [
        DEPOSIT_TAG,
        BigInt(args.chainId),
        args.router as Address,
        args.beneficiary as Address,
        args.fee,
        args.feeRecipient as Address,
        args.salt as Hex,
      ]
    )
  )
}

/** SourceRouter 的 nonce 標籤：前端自行計算，不採用 Gateway 回報的值（兩者不同即停止）。 */
export const BURN_TAG: Hex = keccak256(stringToBytes('x402.SourceRouter.burnWithAuthorization'))

/**
 * 與 SourceRouter.burnNonce 相同：
 * keccak256(abi.encode(BURN_TAG, chainId, router, beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt))。
 * 代送者更改受益人、手續費、收款人、Circle 費用上限或 finality 時，Router 算出的 nonce 就不是使用者簽過的，USDC 會拒絕。
 */
export function sourceRouterBurnNonce(args: {
  chainId: number
  router: string
  beneficiary: string
  fee: bigint
  feeRecipient: string
  maxFee: bigint
  minFinalityThreshold: number
  salt: string
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint32' },
        { type: 'bytes32' },
      ],
      [
        BURN_TAG,
        BigInt(args.chainId),
        args.router as Address,
        args.beneficiary as Address,
        args.fee,
        args.feeRecipient as Address,
        args.maxFee,
        args.minFinalityThreshold,
        args.salt as Hex,
      ]
    )
  )
}

export function receiveAuthorizationTypedData(args: {
  usdcDomain: { name: string; version: string; chainId: number; verifyingContract: string }
  from: string
  router: string
  value: bigint
  validAfter: bigint
  validBefore: bigint
  nonce: Hex
}) {
  return {
    domain: {
      name: args.usdcDomain.name,
      version: args.usdcDomain.version,
      chainId: args.usdcDomain.chainId,
      verifyingContract: args.usdcDomain.verifyingContract as Address,
    },
    types: RECEIVE_WITH_AUTHORIZATION_TYPES,
    primaryType: 'ReceiveWithAuthorization' as const,
    message: {
      from: args.from as Address,
      to: args.router as Address,
      value: args.value,
      validAfter: args.validAfter,
      validBefore: args.validBefore,
      nonce: args.nonce,
    },
  }
}

/** 65-byte 簽名拆成 Router 需要的 (v, r, s)；v 一律為 27／28。 */
export function splitSignature(signature: Hex): { v: number; r: Hex; s: Hex } {
  const sig = parseSignature(signature)
  const v = sig.v !== undefined ? Number(sig.v) : 27 + (sig.yParity ?? 0)
  return { v: v < 27 ? v + 27 : v, r: sig.r, s: sig.s }
}

// ── 爭議（§2、§6）─────────────────────────────────────────────────────────────

export const MIN_DISPUTE_BOND = BigInt(100_000) // 0.1 USDC（D2）

/** 保證金 = max(0.1 USDC, 爭議金額 / 10)，整數除法（與 Dispute.computeBond 相同）。 */
export function disputeBond(disputedAmount: bigint): bigint {
  const proportional = disputedAmount / BigInt(10)
  return proportional > MIN_DISPUTE_BOND ? proportional : MIN_DISPUTE_BOND
}

/**
 * openDispute 可接受的最大金額：鏈上結算額扣掉已因雙簽補償的金額（Dispute.getCompensated；規格 v3 §6.4）。
 * 與合約的 `rec.amount - _compensated[macaroonId]` 相同；不會是負值。
 */
export function disputableAmount(settledAmount: bigint, compensated: bigint): bigint {
  return settledAmount > compensated ? settledAmount - compensated : BigInt(0)
}

export const DISPUTE_REASONS = lazy(() => ([
  { value: 0, key: 'OVERCHARGE', label: t("收費超過實際用量"), hint: t("供應商回報並結算的金額高於你認為應付的金額。") },
  { value: 1, key: 'SERVICE_NOT_DELIVERED', label: t("已結算但未交付"), hint: t("這筆款項已上鏈結算，但你主張服務沒有交付。") },
] as const))

/**
 * 證據雜湊：鏈上只保存雜湊，原文由當事人自行保存並在仲裁時出示。
 * 以 NFC 正規化後的 UTF-8 做 keccak256；空白內容不產生雜湊（合約拒絕 0）。
 */
export function evidenceHashOf(text: string): Hex | null {
  const normalized = text.normalize('NFC').trim()
  if (normalized === '') return null
  return keccak256(stringToBytes(normalized))
}

export interface DisputeTimeline {
  /** 證據期截止（供應商需在此前提交證據） */
  evidenceDeadline: number | null
  /** 供應商未提交證據時，證據期滿後任何人可 autoResolve（全額退款） */
  canAutoResolveAfter: number | null
  /** 供應商已提交證據時，證據期滿再加仲裁期 7 天後任何人可 resolveByTimeout（不退款、退還保證金，D1） */
  canTimeoutAfter: number | null
}

export const ARBITRATION_PERIOD_SEC = 7 * 24 * 3600

export function disputeTimeline(evidenceDeadline: number | null): DisputeTimeline {
  if (evidenceDeadline === null) return { evidenceDeadline: null, canAutoResolveAfter: null, canTimeoutAfter: null }
  return {
    evidenceDeadline,
    canAutoResolveAfter: evidenceDeadline,
    canTimeoutAfter: evidenceDeadline + ARBITRATION_PERIOD_SEC,
  }
}

const OPEN_DISPUTE_STATUSES = ['OPENED', 'EVIDENCE_PERIOD', 'ARBITRATION']

/** Dispute 合約 DisputeStatus 的順序（IDispute.sol） */
export const CHAIN_DISPUTE_STATUSES = ['OPENED', 'EVIDENCE_PERIOD', 'ARBITRATION', 'RESOLVED', 'REJECTED', 'AUTO_RESOLVED', 'TIMED_OUT'] as const
const CHAIN_EVIDENCE_PERIOD = 1

export type DisputeAction = 'evidence' | 'auto' | 'timeout'

export interface ChainDisputeState {
  /** getDispute 回傳的 openedAt 不為 0 */
  exists: boolean
  /** DisputeStatus 的數值 */
  status: number
  evidenceDeadline: number
  providerResponded: boolean
  user: string
  provider: string
}

/**
 * 送出前以鏈上狀態核對爭議操作（FE-FIX-04）。條件與 Dispute.sol 相同：
 *   三個操作都要求狀態仍是 EVIDENCE_PERIOD（_getOpenDispute）；
 *   submitEvidence：鏈上時間 ≤ 證據期截止，且呼叫者是使用者或供應商；
 *   autoResolve：鏈上時間 > 證據期截止，且供應商沒有提交證據；
 *   resolveByTimeout：供應商已提交證據，且鏈上時間 > 證據期截止 + 7 天。
 * 畫面的按鈕依 Gateway 的鏡像顯示，Indexer 落後時可能與鏈上不同；這裡回傳不能送出的原因，可以送出時回傳 null。
 * chainNow 用最新區塊的時間，不用電腦時鐘。
 */
export function disputeActionProblem(action: DisputeAction, chain: ChainDisputeState, chainNow: number, caller: string | null): string | null {
  if (!chain.exists) return t("鏈上沒有這筆爭議。")
  if (chain.status !== CHAIN_EVIDENCE_PERIOD) {
    const name = CHAIN_DISPUTE_STATUSES[chain.status] ?? String(chain.status)
    return t("鏈上狀態已是 {0}，這筆爭議不能再操作；畫面的資料可能落後，已重新整理。", name)
  }
  if (action === 'evidence') {
    if (chainNow > chain.evidenceDeadline) return t("鏈上的證據期已結束，不能再提交證據。")
    const me = caller?.toLowerCase() ?? ''
    if (me !== chain.user.toLowerCase() && me !== chain.provider.toLowerCase()) return t("目前的錢包不是這筆爭議的使用者或供應商。")
    return null
  }
  if (action === 'auto') {
    if (chainNow <= chain.evidenceDeadline) return t("鏈上的證據期還沒結束，還不能觸發全額退款。")
    if (chain.providerResponded) return t("供應商已在鏈上提交證據，不能觸發全額退款；需等仲裁，或仲裁期限過後改觸發逾時結案。")
    return null
  }
  if (!chain.providerResponded) return t("供應商沒有在鏈上提交證據，應改為觸發全額退款（autoResolve）。")
  if (chainNow <= chain.evidenceDeadline + ARBITRATION_PERIOD_SEC) return t("鏈上的仲裁期限還沒到，還不能觸發逾時結案。")
  return null
}

export function isDisputeOpen(status: string): boolean {
  return OPEN_DISPUTE_STATUSES.includes(status)
}

// ── Exit（§3）───────────────────────────────────────────────────────────────

/** Exit 視窗 = MAX_MACAROON_TTL + challengePeriod；可領取時間 = 發起時間 + 視窗。 */
export function exitWindowSec(params: { maxMacaroonTtl?: number | null; challengePeriod?: number | null }): number | null {
  const ttl = params.maxMacaroonTtl
  const challenge = params.challengePeriod
  if (typeof ttl !== 'number' || typeof challenge !== 'number' || ttl <= 0 || challenge <= 0) return null
  return ttl + challenge
}

export type ExitPhase = 'none' | 'waiting' | 'claimable' | 'finalized' | 'cancelled' | 'unknown'

/** 鏈上 ExitStatus：0 NONE、1 ACTIVE、2 FINALIZED、3 CANCELLED。 */
export function exitPhase(status: number | null, claimableAt: number | null, nowSec: number): ExitPhase {
  switch (status) {
    case 0:
      return 'none'
    case 1:
      if (claimableAt === null) return 'unknown'
      return nowSec >= claimableAt ? 'claimable' : 'waiting'
    case 2:
      return 'finalized'
    case 3:
      return 'cancelled'
    default:
      return 'unknown'
  }
}

/**
 * 進行中 Exit 的進度（0～100）。只用這次 Exit 自己的 requestedAt 與 claimableAt：
 * 挑戰期在 Exit 進行中被調整時，已發起的 Exit 可領取時間不變，進度也不能跟著變（F-8）。
 */
export function exitProgress(requestedAt: number, claimableAt: number, nowSec: number): number {
  const span = claimableAt - requestedAt
  if (!(span > 0)) return nowSec >= claimableAt ? 100 : 0
  return Math.min(100, Math.max(0, ((nowSec - requestedAt) / span) * 100))
}

/**
 * Exit 的挑戰項目（FIX_PLAN C-1／C-2 的新版 ExitManager）：挑戰不再扣減申報金額，只把該圈存的上限記為「未釋放」；
 * 領取時支付 min(amount, 可用餘額 − 未釋放的挑戰上限)（飽和減法）。項目在鏈上已結算、或已過結算期限時可以釋放。
 */
export interface ExitChallengeItem {
  macaroonId: string
  cap: bigint
  settleDeadline: number
  /** Vault.isSettled(macaroonId) */
  settled: boolean
}

/** 可以釋放：已上鏈結算，或鏈上時間已超過結算期限（之後不可能再結算）。 */
export function isChallengeReleasable(item: ExitChallengeItem, chainNowSec: number): boolean {
  return item.settled || chainNowSec > item.settleDeadline
}

export interface ExitClaimPlan {
  releasable: ExitChallengeItem[]
  /** 仍可能結算、必須保留的項目 */
  pending: ExitChallengeItem[]
  releasableAmount: bigint
  /** 釋放之後仍未釋放的挑戰上限 */
  outstandingAfter: bigint
  /** 預計領回 = min(amount, max(0, 可用餘額 − outstandingAfter)) */
  payout: bigint
  /** 要送出的釋放清單，每批不超過 maxItems（合約的 MAX_RELEASE_ITEMS） */
  chunks: string[][]
}

/**
 * 領取計畫。cap 為 0 的項目視為已釋放而略過。預計領回只是畫面上的估算，實際金額以合約計算為準。
 */
export function exitClaimPlan(args: {
  amount: bigint
  available: bigint
  outstanding: bigint
  items: readonly ExitChallengeItem[]
  chainNowSec: number
  maxItems: number
}): ExitClaimPlan {
  const zero = BigInt(0)
  const active = args.items.filter((item) => item.cap > zero)
  const releasable = active.filter((item) => isChallengeReleasable(item, args.chainNowSec))
  const pending = active.filter((item) => !isChallengeReleasable(item, args.chainNowSec))
  const releasableAmount = releasable.reduce((sum, item) => sum + item.cap, zero)
  const outstandingAfter = args.outstanding > releasableAmount ? args.outstanding - releasableAmount : zero
  const free = args.available > outstandingAfter ? args.available - outstandingAfter : zero
  const payout = args.amount < free ? args.amount : free
  const size = Math.max(1, Math.floor(args.maxItems))
  const ids = releasable.map((item) => item.macaroonId)
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size))
  return { releasable, pending, releasableAmount, outstandingAfter, payout, chunks }
}

// ── 供應商（Registry）───────────────────────────────────────────────────────

/** 解質押冷卻 7 天，且須晚於最後一筆鏈上結算的爭議窗口（§2）。 */
export const UNSTAKE_COOLDOWN_SEC = 7 * 24 * 3600

/** X25519 公鑰：選填，填寫時必須正好 32 bytes（Registry 的檢查）。 */
export function parsePubKeyInput(text: string): { ok: true; value: Hex } | { ok: false; reason: string } {
  const value = text.trim()
  if (value === '') return { ok: true, value: '0x' }
  if (!/^0x[0-9a-fA-F]*$/.test(value)) return { ok: false, reason: t("必須是 0x 開頭的十六進位字串") }
  if (value.length !== 66) return { ok: false, reason: t("X25519 公鑰必須正好 32 bytes（64 個十六進位字元）") }
  return { ok: true, value: value.toLowerCase() as Hex }
}

/** 服務端點：必須是 https 網址（本機測試允許 http://localhost）。長度上限與 Gateway 的顯示上限一致。 */
export function validateEndpointInput(text: string): string | null {
  const value = text.trim()
  if (value === '') return t("請輸入服務端點")
  if (value.length > 2048) return t("網址太長")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return t("不是合法的網址")
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return t("必須使用 https")
  if (url.username || url.password) return t("網址不可包含帳號密碼")
  return null
}

// ── 交易時間 ───────────────────────────────────────────────────────────────

/** 簽名請求的時間戳：以 Gateway 的時間為準（若有），避免使用者電腦時間偏差造成簽名被拒。 */
export function requestTimestamp(serverTime: number | null | undefined, fetchedAtMs: number | null | undefined, nowMs: number): number {
  if (typeof serverTime === 'number' && typeof fetchedAtMs === 'number' && fetchedAtMs > 0) {
    return Math.floor(serverTime + (nowMs - fetchedAtMs) / 1000)
  }
  return Math.floor(nowMs / 1000)
}

/**
 * 所有簽名時間戳（AuthQuery、出金申請）的單一入口：以 `/meta` 的 serverTime 與取得時間校正本機時鐘（F-3）。
 * Gateway 以 SIGNATURE_WINDOW_SECONDS（300 秒）檢查時間戳；電腦時鐘偏差超過這個值時，未校正的簽名一律被拒。
 */
export function signatureTimestamp(meta: { serverTime: number | null; fetchedAtMs: number | null } | null | undefined, nowMs: number): number {
  return requestTimestamp(meta?.serverTime, meta?.fetchedAtMs, nowMs)
}

// ── 金額輸入（任意小數位）──────────────────────────────────────────────────

/** 十進位字串 → 最小單位（不經過浮點數）。不接受負數、科學記號或超過 decimals 位小數。 */
export function parseDecimalInput(text: string, decimals: number): bigint | null {
  const value = text.trim()
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null
  const re = decimals === 0 ? /^\d{1,30}$/ : new RegExp(`^\\d{1,30}(\\.\\d{0,${decimals}})?$`)
  if (!re.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  return BigInt(`${whole}${fraction.padEnd(decimals, '0')}`)
}

/** 隨機 32 bytes（Gasless 的 salt）。 */
export function randomBytes32(): Hex {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex
}
