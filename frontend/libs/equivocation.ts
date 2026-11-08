import { t } from '@/libs/i18n'
/**
 * 雙簽舉證（FE-REQ-03；規格 v3 §6.4、D14）。純函式，可直接以 node 測試。
 *
 * 衝突：同一供應商對同一張憑證簽了兩份 actualAmount 不同的 UsageReport。金額相同、只有 reportedAt 不同是合法重試，不算衝突。
 * 任何人可呼叫 Dispute.slashEquivocation(reportA, sigA, reportB, sigB)：合約記下較低的金額（之後依此補償使用者），
 * 並對已註冊的供應商罰沒一次質押。
 *
 * 簽名的來源：
 *   - Gateway 收過的全部回報（GET /macaroons/{id}/evidence 的 reports，含被拒絕的衝突回報）與證據包裡被接受的那份
 *   - 憑證的上鏈交易：供應商以另一個金額自行送鏈時，那份簽名只在 Vault.postSettlement 的 calldata 裡
 * 這裡在送出前先以 EIP-712 在本機還原每一份簽名的簽署者，只採用「簽署者就是憑證上的供應商」的回報，
 * 並挑出金額最低的一份與任一不同金額的一份：合約記下的是所有舉證中最小的較低金額，較低的金額補償使用者較多。
 */
import { decodeFunctionData, isAddress, recoverTypedDataAddress, type Hex } from 'viem'
import { VAULT_ABI } from './contracts'
import { x402Domain } from './protocol'
import { normalizeSignature } from './self-settle'

type Address = `0x${string}`
type Rec = Record<string, unknown>

export const USAGE_REPORT_TYPES = {
  UsageReport: [
    { name: 'macaroonId', type: 'bytes32' },
    { name: 'actualAmount', type: 'uint256' },
    { name: 'reportedAt', type: 'uint256' },
  ],
} as const

export type ReportSource = 'accepted' | 'gateway' | 'on-chain'

export interface SignedReport {
  report: { macaroonId: Hex; actualAmount: bigint; reportedAt: bigint }
  signature: Hex
  source: ReportSource
}

export interface EquivocationPair {
  /** 金額較低的一份 */
  a: SignedReport
  b: SignedReport
  signer: Address
  lower: bigint
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/

function uintOf(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= BigInt(0) ? value : null
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return null
}

function sigOf(value: unknown): Hex | null {
  try {
    return normalizeSignature(value)
  } catch {
    return null
  }
}

export interface EvidenceResponseInfo {
  /** 鏈上使用的 bytes32 憑證編號 */
  macaroonId: Hex
  provider: Address
  chainId: number
  vault: Address
  /** 憑證的上鏈交易；尚未上鏈為 null */
  onChainTxHash: Hex | null
  reports: SignedReport[]
}

/**
 * 解析 GET /macaroons/{id}/evidence 的回應。格式不對的單筆回報略過（之後簽名核對也會排除），
 * 證據包本身缺少必要欄位時拋出。
 */
export function parseEvidenceResponse(body: unknown): EvidenceResponseInfo {
  const rec = (body ?? {}) as Rec
  const e = (rec.evidence ?? {}) as Rec
  const a = (e.authorization ?? {}) as Rec
  const ticket = (rec.ticket ?? {}) as Rec
  const macaroonId = e.macaroonId
  if (typeof macaroonId !== 'string' || !BYTES32_RE.test(macaroonId)) throw new Error(t("證據包沒有 bytes32 的憑證編號"))
  if (typeof a.provider !== 'string' || !isAddress(a.provider, { strict: false })) throw new Error(t("證據包沒有供應商位址"))
  if (typeof e.vault !== 'string' || !isAddress(e.vault, { strict: false })) throw new Error(t("證據包沒有 Vault 位址"))
  const chainId = Number(e.chainId)
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(t("證據包沒有鏈的編號"))

  const reports: SignedReport[] = []
  const add = (amount: unknown, reportedAt: unknown, signature: unknown, source: ReportSource) => {
    const actualAmount = uintOf(amount)
    const at = uintOf(reportedAt)
    const sig = sigOf(signature)
    if (actualAmount === null || at === null || sig === null) return
    reports.push({ report: { macaroonId: macaroonId as Hex, actualAmount, reportedAt: at }, signature: sig, source })
  }
  const accepted = e.report as Rec | null | undefined
  if (accepted && e.providerSignature) add(accepted.actualAmount, accepted.reportedAt, e.providerSignature, 'accepted')
  if (Array.isArray(rec.reports)) {
    for (const r of rec.reports as Rec[]) if (r && typeof r === 'object') add(r.actualAmount, r.reportedAt, r.signature, 'gateway')
  }
  const tx = ticket.onChainTxHash
  return {
    macaroonId: macaroonId as Hex,
    provider: a.provider as Address,
    chainId,
    vault: e.vault as Address,
    onChainTxHash: typeof tx === 'string' && BYTES32_RE.test(tx) ? (tx as Hex) : null,
    reports,
  }
}

/**
 * 從 Vault.postSettlement 交易的 input 取出這張憑證的回報與供應商簽名。
 * 交易不是直接呼叫 postSettlement（例如經由其他合約）或找不到這張憑證時回傳 null。
 */
export function reportFromSettlementInput(input: Hex, macaroonId: Hex): SignedReport | null {
  let decoded
  try {
    decoded = decodeFunctionData({ abi: VAULT_ABI, data: input })
  } catch {
    return null
  }
  if (decoded.functionName !== 'postSettlement') return null
  const [items] = decoded.args as readonly [readonly { auth: { macaroonId: Hex }; report: SignedReport['report']; providerSig: Hex }[]]
  const item = items.find((x) => x.auth.macaroonId.toLowerCase() === macaroonId.toLowerCase())
  if (!item || item.report.macaroonId.toLowerCase() !== macaroonId.toLowerCase()) return null
  const sig = sigOf(item.providerSig)
  if (!sig) return null
  return { report: { ...item.report }, signature: sig, source: 'on-chain' }
}

export function usageReportTypedData(chainId: number, vault: string, report: SignedReport['report']) {
  return { domain: x402Domain(chainId, vault), types: USAGE_REPORT_TYPES, primaryType: 'UsageReport' as const, message: report }
}

/**
 * 找出可舉證的一對：簽署者都是憑證上的供應商、金額不同。挑金額最低的一份，配上金額最高的一份。
 * 沒有任何一份簽名能還原成供應商，或所有供應商簽的回報金額都相同時回傳 null。
 */
export async function findEquivocation(
  reports: readonly SignedReport[],
  ctx: { chainId: number; vault: string; macaroonId: Hex; provider: string },
): Promise<EquivocationPair | null> {
  const seen = new Set<string>()
  const valid: SignedReport[] = []
  for (const r of reports) {
    if (r.report.macaroonId.toLowerCase() !== ctx.macaroonId.toLowerCase()) continue
    const key = r.signature.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    let signer: string
    try {
      signer = await recoverTypedDataAddress({ ...usageReportTypedData(ctx.chainId, ctx.vault, r.report), signature: r.signature })
    } catch {
      continue
    }
    if (signer.toLowerCase() === ctx.provider.toLowerCase()) valid.push(r)
  }
  if (valid.length < 2) return null
  const sorted = [...valid].sort((x, y) => (x.report.actualAmount < y.report.actualAmount ? -1 : x.report.actualAmount > y.report.actualAmount ? 1 : 0))
  const a = sorted[0]
  const b = sorted[sorted.length - 1]
  if (a.report.actualAmount === b.report.actualAmount) return null
  return { a, b, signer: ctx.provider as Address, lower: a.report.actualAmount }
}

export function reportSourceText(source: ReportSource): string {
  switch (source) {
    case 'accepted':
      return t("Gateway 接受的回報")
    case 'gateway':
      return t("Gateway 收到的回報")
    case 'on-chain':
      return t("上鏈交易中的回報")
  }
}
