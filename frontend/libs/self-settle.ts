import { t } from '@/libs/i18n'
/**
 * 供應商以證據檔自行送鏈結算（規格 v3 §3 階段二、§11「Gateway 失聯」；D14）。純函式，可直接以 node 測試。
 *
 * 規則與 Backend/sdk/provider/evidence.js、settle.js 相同；合約（Vault._trySettle）才是最終判定，這裡只是事先檢查並說明：
 *   now ≤ E + SETTLEMENT_GRACE                      階段一：需要 Gateway 的結算附署；任何人可代送
 *   之後到 E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW  階段二：不需要結算附署
 *   更晚                                             不能再結算
 *
 * 接受的檔案形狀：單一證據包、陣列、{ data: [{ evidence }] }、{ items: [{ evidence }] }（整批匯出）、{ ticket, evidence }。
 * 鏈上以 macaroonId 去重，重送不會重複扣款，所以結果不明時可以重新檢查後再送。
 */
import { compactSignatureToSignature, isAddress, parseCompactSignature, parseSignature, serializeSignature, type Hex } from 'viem'
import { EVIDENCE_EXPORT_FORMAT } from './evidence-export'

export const EVIDENCE_VERSION = 'x402-evidence-v3'

type Address = `0x${string}`
type Rec = Record<string, unknown>

export interface SettlementItem {
  auth: { user: Address; provider: Address; macaroonId: Hex; maxCap: bigint; chainId: bigint; expiresAt: bigint; nonce: bigint }
  userSig: Hex
  lockAttestation: Hex
  report: { macaroonId: Hex; actualAmount: bigint; reportedAt: bigint }
  providerSig: Hex
  settlementAttestation: Hex
}

/** 圈存授權與兩個簽名：挑戰 Exit 只需要這些，不需要用量回報（FE-REQ-02） */
export interface LockItem {
  auth: SettlementItem['auth']
  userSig: Hex
  /** Gateway 的圈存附署 */
  lockAttestation: Hex
}

export interface SettlementEvidence {
  macaroonId: Hex
  chainId: number
  vault: Address
  user: Address | null
  provider: Address | null
  expiresAt: bigint | null
  amount: bigint | null
  hasAttestation: boolean
  /** 可以送鏈的項目；沒有已簽名的用量回報或內容有誤時為 null */
  item: SettlementItem | null
  /** 圈存授權與簽名（挑戰 Exit 用）；授權或簽名格式有誤時為 null。沒有用量回報也會有 */
  lock: LockItem | null
  /** 內容有誤的說明；沒有問題時為 null */
  problem: string | null
}

export interface ParsedEvidenceFile {
  evidences: SettlementEvidence[]
  /** 整批匯出的檔頭；標示不完整時要提醒使用者 */
  complete: boolean | null
  chainId: number
  vault: Address
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/

function fileError(message: string): Error {
  return new Error(t("證據檔格式不正確：{0}", message))
}

function isBytes32(value: unknown): value is Hex {
  return typeof value === 'string' && BYTES32_RE.test(value)
}

function sameText(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}

/** 轉成 65 bytes 的簽名（v 為 27／28）；也接受 64 bytes 的 compact 簽名。不合法時拋出。 */
export function normalizeSignature(value: unknown): Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) throw new Error('not a hex signature')
  const bytes = (value.length - 2) / 2
  if (bytes === 65) return serializeSignature(parseSignature(value as Hex))
  if (bytes === 64) return serializeSignature(compactSignatureToSignature(parseCompactSignature(value as Hex)))
  throw new Error(`signature has ${bytes} bytes`)
}

function bigIntOf(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if ((typeof value === 'string' && /^\d+$/.test(value)) || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return BigInt(value)
  throw new Error('not an unsigned integer')
}

/** 單一證據包 → 圈存授權與簽名。內容有誤時拋出。 */
export function toLockItem(e: Rec): LockItem {
  const a = e.authorization as Rec
  if (!isAddress(String(a.user), { strict: false }) || !isAddress(String(a.provider), { strict: false })) throw new Error('bad address')
  if (!sameText(a.macaroonId, e.macaroonId)) throw new Error('macaroonId mismatch')
  return {
    auth: {
      user: a.user as Address,
      provider: a.provider as Address,
      macaroonId: a.macaroonId as Hex,
      maxCap: bigIntOf(a.maxCap),
      chainId: bigIntOf(a.chainId),
      expiresAt: bigIntOf(a.expiresAt),
      nonce: bigIntOf(a.nonce),
    },
    userSig: normalizeSignature(e.userSignature),
    lockAttestation: normalizeSignature(e.lockAttestation),
  }
}

/** 單一證據包 → 結算項目。沒有已簽名的用量回報時回傳 null；內容有誤時拋出。 */
export function toSettlementItem(e: Rec): SettlementItem | null {
  const a = e.authorization as Rec
  const report = e.report as Rec | null | undefined
  if (!report || !e.providerSignature) return null
  if (!isAddress(String(a.user), { strict: false }) || !isAddress(String(a.provider), { strict: false })) throw new Error('bad address')
  if (!sameText(a.macaroonId, e.macaroonId) || !sameText(report.macaroonId, e.macaroonId)) throw new Error('macaroonId mismatch')
  return {
    auth: {
      user: a.user as Address,
      provider: a.provider as Address,
      macaroonId: a.macaroonId as Hex,
      maxCap: bigIntOf(a.maxCap),
      chainId: bigIntOf(a.chainId),
      expiresAt: bigIntOf(a.expiresAt),
      nonce: bigIntOf(a.nonce),
    },
    userSig: normalizeSignature(e.userSignature),
    lockAttestation: normalizeSignature(e.lockAttestation),
    report: { macaroonId: report.macaroonId as Hex, actualAmount: bigIntOf(report.actualAmount), reportedAt: bigIntOf(report.reportedAt) },
    providerSig: normalizeSignature(e.providerSignature),
    settlementAttestation: e.settlementAttestation ? normalizeSignature(e.settlementAttestation) : '0x',
  }
}

function parseOne(e: Rec): SettlementEvidence {
  const a = e.authorization as Rec
  const report = e.report as Rec | null | undefined
  const base: SettlementEvidence = {
    macaroonId: e.macaroonId as Hex,
    chainId: Number(e.chainId),
    vault: e.vault as Address,
    user: typeof a.user === 'string' ? (a.user as Address) : null,
    provider: typeof a.provider === 'string' ? (a.provider as Address) : null,
    expiresAt: null,
    amount: null,
    hasAttestation: !!e.settlementAttestation,
    item: null,
    lock: null,
    problem: null,
  }
  try {
    base.lock = toLockItem(e)
  } catch {
    base.lock = null
  }
  try {
    base.expiresAt = bigIntOf(a.expiresAt)
    if (report) base.amount = bigIntOf(report.actualAmount)
    base.item = toSettlementItem(e)
  } catch {
    base.item = null
    base.problem = t("證據內容有誤（簽名或欄位格式不正確）")
  }
  return base
}

/** 解析證據檔（已是 JSON）。形狀不對、不同鏈或不同 Vault 時拋出：重試不會改變結果，也不該混著送。 */
export function parseEvidenceFile(raw: unknown): ParsedEvidenceFile {
  if (raw === null || typeof raw !== 'object') throw fileError(t("必須是 JSON 物件或陣列"))
  const rec = raw as Rec
  let list: unknown[]
  let header: Rec | null = null
  if (Array.isArray(raw)) list = raw
  else if (Array.isArray(rec.items)) {
    if (rec.format !== undefined && rec.format !== EVIDENCE_EXPORT_FORMAT) throw fileError(t("不認得的匯出格式"))
    list = rec.items
    header = rec
  } else if (Array.isArray(rec.data)) list = rec.data
  else if (rec.evidence && typeof rec.evidence === 'object' && !Array.isArray(rec.evidence)) list = [rec.evidence]
  else if (rec.version !== undefined) list = [rec]
  else throw fileError(t("找不到證據包"))
  if (list.length === 0) throw fileError(t("找不到證據包"))

  const bundles = list.map((x, i) => {
    const wrapped = x && typeof x === 'object' ? ((x as Rec).evidence as unknown) : null
    const e = (wrapped && typeof wrapped === 'object' ? wrapped : x) as Rec | null
    if (!e || typeof e !== 'object') throw fileError(t("第 {0} 筆不是物件", i + 1))
    if (e.version !== EVIDENCE_VERSION) throw fileError(t("第 {0} 筆不是 {1}", i + 1, EVIDENCE_VERSION))
    if (!e.authorization || typeof e.authorization !== 'object') throw fileError(t("第 {0} 筆沒有使用者授權", i + 1))
    if (!isBytes32(e.macaroonId)) throw fileError(t("第 {0} 筆沒有 bytes32 的憑證編號", i + 1))
    if (typeof e.vault !== 'string' || !isAddress(e.vault, { strict: false })) throw fileError(t("第 {0} 筆沒有 Vault 位址", i + 1))
    return e
  })

  const chainId = Number(bundles[0].chainId)
  const vault = bundles[0].vault as Address
  if (bundles.some((e) => Number(e.chainId) !== chainId)) throw fileError(t("檔案裡有不同鏈的證據"))
  if (bundles.some((e) => !sameText(e.vault, vault))) throw fileError(t("檔案裡有不同 Vault 的證據"))
  if (header) {
    if (header.chainId !== undefined && Number(header.chainId) !== chainId) throw fileError(t("檔頭的鏈與證據不同"))
    if (header.vault !== undefined && !sameText(header.vault, vault)) throw fileError(t("檔頭的 Vault 與證據不同"))
  }
  return {
    evidences: bundles.map(parseOne),
    complete: header && typeof header.complete === 'boolean' ? header.complete : null,
    chainId,
    vault,
  }
}

// ── 期限與階段 ─────────────────────────────────

export type EvidenceState =
  /** 階段一，有 Gateway 結算附署：現在就能送 */
  | 'ready-phase1'
  /** 階段二：不需要結算附署，現在就能送 */
  | 'ready-phase2'
  /** 階段一但沒有結算附署：等階段二開始 */
  | 'waiting'
  | 'settled'
  | 'deadline-passed'
  /** 用量為 0：鏈下全額釋放，不上鏈（D15） */
  | 'zero'
  /** 沒有已簽名的用量回報：這裡無法送出 */
  | 'no-report'
  | 'invalid'
  /** 讀不到鏈上狀態：不代表失敗，稍後重新檢查 */
  | 'unknown'

export interface EvidenceTiming {
  now: bigint
  grace: bigint
  selfWindow: bigint
}

export interface EvidenceStatus {
  state: EvidenceState
  /** 階段二開始的時間（秒）；E + SETTLEMENT_GRACE */
  phase2At: bigint | null
  /** 結算期限（秒）；E + SETTLEMENT_GRACE + SELF_SETTLE_WINDOW */
  deadline: bigint | null
}

/** 時間邊界與合約相同（Vault._trySettle）：等於 E + GRACE 仍是階段一，等於期限仍可結算。 */
export function classifyEvidence(e: SettlementEvidence, timing: EvidenceTiming | null, settled: boolean | null): EvidenceStatus {
  const phase2At = e.expiresAt !== null && timing ? e.expiresAt + timing.grace : null
  const deadline = phase2At !== null && timing ? phase2At + timing.selfWindow : null
  const result = (state: EvidenceState): EvidenceStatus => ({ state, phase2At, deadline })
  if (e.problem) return result('invalid')
  if (e.amount === BigInt(0)) return result('zero')
  if (!e.item) return result('no-report')
  if (settled === true) return result('settled')
  if (settled === null || !timing || phase2At === null || deadline === null) return result('unknown')
  if (timing.now > deadline) return result('deadline-passed')
  if (timing.now > phase2At) return result('ready-phase2')
  return result(e.hasAttestation ? 'ready-phase1' : 'waiting')
}

export function isReady(state: EvidenceState): boolean {
  return state === 'ready-phase1' || state === 'ready-phase2'
}

// ── 分批 ─────────────────────────────────────

/** 每批 calldata 的位元組上限，與 SDK 相同：低於交易池約 128 KiB，每筆約 1 KB。 */
export const MAX_BATCH_BYTES = 100_000
/** 每批 gas 上限，與 SDK 相同：低於 Base 的單筆交易上限 16,777,216。 */
export const MAX_BATCH_GAS = BigInt(14_000_000)

/** 依位元組上限切批。呼叫端先依期限排序，期限早的先送。 */
export function planBatches<T>(items: readonly T[], sizeOf: (item: T) => number, maxBytes: number = MAX_BATCH_BYTES): T[][] {
  const batches: T[][] = []
  let current: T[] = []
  let size = 0
  for (const item of items) {
    const bytes = sizeOf(item)
    if (current.length > 0 && size + bytes > maxBytes) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(item)
    size += bytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** 期限早的先送 */
export function byExpiry<T extends { expiresAt: bigint | null }>(a: T, b: T): number {
  const x = a.expiresAt ?? BigInt(0)
  const y = b.expiresAt ?? BigInt(0)
  return x < y ? -1 : x > y ? 1 : 0
}

/** 合約 SettlementItemRejected 的原因（Vault.sol 的 R_* 常數）。 */
export function rejectReasonText(code: number): string {
  switch (code) {
    case 1:
      return t("已在鏈上結算")
    case 2:
      return t("憑證編號不一致")
    case 3:
      return t("金額無效")
    case 4:
      return t("鏈不符")
    case 5:
      return t("使用者簽名無效")
    case 6:
      return t("Gateway 圈存附署無效")
    case 7:
      return t("供應商簽名無效")
    case 8:
      return t("已過結算期限")
    case 9:
      return t("Gateway 結算附署無效")
    case 10:
      return t("付款人的餘額不足")
    // 委派簽名（支出委託）的原因（規格 v3 §5；13 是暫時性，區塊時間追上就成立，其餘重送也不會成功）
    case 11:
      return t("委託的擁有者不是付款人")
    case 12:
      return t("超過委託的單張上限")
    case 13:
      return t("委託還沒生效（可在期限前重送）")
    case 14:
      return t("委託已撤銷，這張憑證超出撤銷界線")
    case 15:
      return t("委託的剩餘額度不夠")
    case 16:
      return t("憑證期限在委託期間之外")
    default:
      return t("原因未知（代碼 {0}）", code)
  }
}

/** 同時最多 limit 個的逐項處理（公開 RPC 有限流）。單項失敗時該項為 null，不影響其他項。 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      try {
        out[i] = await fn(items[i])
      } catch {
        out[i] = null
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}
