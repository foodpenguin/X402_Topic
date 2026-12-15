/**
 * 支出委託的畫面資料：合併代理服務的清單（`GET /console/mandates`，有委派金鑰與今日次數）
 * 與 Gateway 的鏡像（`GET /v1/mandates?owner=`，額度、撤銷、政策）。純函式，不含 React。
 *
 * 狀態：
 *   draft    還沒完成設定：尚未登記，或已登記但還沒有政策（沒有政策就拒絕簽發）
 *   active   已登記、有政策、允許清單不是空的、沒有暫停
 *   paused   緊急停用（現行政策的允許清單是空的）或對帳不符而暫停簽發
 *   revoked  已在鏈上撤銷（或擁有者丟棄了尚未登記的草稿）
 *   expired  已過期，或尚未登記就過了登記截止時間
 * 額度原樣顯示：remaining = totalCap − used − open 可以是負值，不截成 0。
 */
import type { ServiceMandate } from '@/libs/agent-mandates'
import type { PolicyDocument } from '@/libs/agent-policy'
import type { GatewayMandate } from '@/libs/api/mandates'
import type { MandateFields } from '@/libs/mandate'

export type MandateStatus = 'draft' | 'active' | 'paused' | 'revoked' | 'expired'

/** 為什麼是 paused：stopped = 擁有者停用（允許清單空）；reconcile = Gateway 對帳暫停 */
export type PauseKind = 'stopped' | 'reconcile'

/** 下一步：register = 尚未登記（草稿，只能丟棄或等過期）；policy = 已登記，要設定政策 */
export type NextStep = 'register' | 'policy' | null

export interface MandateRow {
  mandateHash: string
  delegateAddress: string
  fields: MandateFields
  service: ServiceMandate
  /** Gateway 的鏡像；Gateway 資料還沒載入或載入失敗時為 null（額度顯示為未知，不當成 0） */
  gateway: GatewayMandate | null
  status: MandateStatus
  pause: PauseKind | null
  nextStep: NextStep
  /** 已用（鏈上已入帳）、占用（open）、剩餘（可為負）；未知為 null */
  used: string | null
  held: string | null
  remaining: string | null
  /** 回報 0 的占用（open 的一部分）與它占 totalCap 的百分比（0～100，四捨五入到整數）；未知為 null */
  zeroReport: string | null
  zeroReportPercent: number | null
  /** 今天（UTC）的付款次數 */
  todayCalls: number
  /** 可以撤銷：還沒撤銷（含尚未登記的草稿，撤銷與登記無關） */
  canRevoke: boolean
  /** 可以緊急停用：已登記、未撤銷、有政策、允許清單還不是空的 */
  canStop: boolean
}

const REVOKED_REASONS = ['revoked', 'owner_retired']

function percentOf(part: string | null, whole: string): number | null {
  if (part === null) return null
  try {
    const w = BigInt(whole)
    if (w <= BigInt(0)) return null
    return Number((BigInt(part) * BigInt(100) + w / BigInt(2)) / w)
  } catch {
    return null
  }
}

export interface StatusInput {
  service: ServiceMandate
  gateway: GatewayMandate | null
  /** 現行政策的允許清單是空的：true／false；政策還沒載入或沒有政策為 null */
  policyEmpty: boolean | null
  nowSec: number
}

export function deriveStatus(input: StatusInput): { status: MandateStatus; pause: PauseKind | null; nextStep: NextStep } {
  const { service, gateway, policyEmpty, nowSec } = input
  const fields = service.mandate
  const none = { pause: null, nextStep: null }

  const revokedOnGateway = gateway !== null && gateway.revokedAt !== null
  const retiredAsRevoked = service.status === 'RETIRED' && service.retiredReason !== null && REVOKED_REASONS.includes(service.retiredReason)
  if (revokedOnGateway || retiredAsRevoked) return { status: 'revoked', ...none }

  // Gateway 資料不可用時：以代理服務的狀態推測（額度與撤銷未知，畫面另標示）
  const registered = gateway !== null ? gateway.registered : service.status === 'ACTIVE'
  if (!registered) {
    if (service.status === 'RETIRED' || nowSec > fields.registerBy) return { status: 'expired', ...none }
    return { status: 'draft', pause: null, nextStep: 'register' }
  }
  if (nowSec >= fields.expiresAt || (service.status === 'RETIRED' && service.retiredReason === 'expired')) return { status: 'expired', ...none }
  if (gateway !== null && gateway.pausedReason !== null) return { status: 'paused', pause: 'reconcile', nextStep: null }
  if (gateway !== null && gateway.policy === null) return { status: 'draft', pause: null, nextStep: 'policy' }
  if (policyEmpty === true) return { status: 'paused', pause: 'stopped', nextStep: null }
  return { status: 'active', ...none }
}

/**
 * 合併兩邊的清單。以代理服務的清單為準（只有它保存委派金鑰，Gateway 上其他來源的委託這裡用不到）；
 * Gateway 清單為 null（尚未載入或失敗）時所有額度都是未知。policyEmpty：以委託編號（小寫）查現行政策的允許清單是否為空。
 */
export function mergeMandates(args: {
  service: ServiceMandate[]
  gateway: GatewayMandate[] | null
  policyEmpty?: ReadonlyMap<string, boolean>
  nowSec: number
}): MandateRow[] {
  const byHash = new Map<string, GatewayMandate>()
  for (const g of args.gateway ?? []) byHash.set(g.mandateHash.toLowerCase(), g)
  return args.service.map((service): MandateRow => {
    const hash = service.mandateHash.toLowerCase()
    const gateway = args.gateway === null ? null : byHash.get(hash) ?? null
    const empty = args.policyEmpty?.get(hash) ?? null
    const { status, pause, nextStep } = deriveStatus({ service, gateway, policyEmpty: empty, nowSec: args.nowSec })
    const totalCap = service.mandate.totalCap
    const zero = gateway?.openZeroReport ?? null
    const live = status !== 'revoked' && status !== 'expired'
    return {
      mandateHash: hash,
      delegateAddress: service.delegateAddress,
      fields: service.mandate,
      service,
      gateway,
      status,
      pause,
      nextStep,
      used: gateway?.used ?? null,
      held: gateway?.open ?? null,
      remaining: gateway?.remaining ?? null,
      zeroReport: zero,
      zeroReportPercent: percentOf(zero, totalCap),
      todayCalls: service.todayCalls,
      canRevoke: !(gateway !== null && gateway.revokedAt !== null) && !(service.status === 'RETIRED' && service.retiredReason !== null && REVOKED_REASONS.includes(service.retiredReason)),
      canStop: live && gateway?.registered === true && gateway.policy !== null && empty !== true,
    }
  })
}

/** 政策的允許清單是否為空（現行政策文件；格式不對視為未知） */
export function policyIsEmpty(policy: PolicyDocument | null): boolean | null {
  return policy === null ? null : policy.allowedProviders.length === 0
}

/**
 * 額度條的比例（0～100，已用與占用各一段，剩下的是剩餘）：以 totalCap 為分母，兩段合計不超過 100
 * （超用時已用先占滿，占用只畫剩下的部分）。額度未知或總額不是正數為 null。
 */
export function quotaShares(totalCap: string, used: string | null, held: string | null): { used: number; held: number } | null {
  if (used === null || held === null) return null
  try {
    const total = BigInt(totalCap)
    if (total <= BigInt(0)) return null
    const pct = (v: bigint) => Math.max(0, Math.min(100, Number((v * BigInt(10000)) / total) / 100))
    const u = pct(BigInt(used))
    const h = Math.min(pct(BigInt(held)), 100 - u)
    return { used: u, held: Math.max(0, h) }
  } catch {
    return null
  }
}

/** 占用裡回報 0 的比例達到這個百分比就用警示色（暫定 50%，實測後調整） */
export const ZERO_REPORT_WARN_PERCENT = 50

export const statusTone = (status: MandateStatus): 'neutral' | 'success' | 'warning' | 'danger' | 'info' =>
  status === 'active' ? 'success' : status === 'paused' ? 'warning' : status === 'draft' ? 'info' : 'neutral'
