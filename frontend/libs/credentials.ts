import { getLang, t, lazy } from '@/libs/i18n'
/**
 * 憑證與鏈上活動的呈現規則（純函式，可直接以 node 測試）。
 * 依據：Backend/docs/Protocol_Spec_v3.md §3（時間線）、§7（帳本）、§8（憑證狀態機）。
 *
 * 原則：
 * - 狀態只顯示協議定義的意義；不認得的值一律顯示為「未知」，不猜測。
 * - 金額未知（null）不等於 0；使用比例只在實際用量已知時才計算。
 */
import type { ChainTx, Ticket } from './api/types'
import { parseAmount } from './format'

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'brand'

export interface StatusInfo {
  label: string
  tone: Tone
  /** 給使用者的一句話說明 */
  hint: string
}

const UNKNOWN: StatusInfo = lazy(() => ({ label: t("未知"), tone: 'neutral', hint: t("Gateway 回報了前端不認得的狀態。") }))

/** 憑證狀態（PG MacaroonTicket.status）。 */
export function ticketStatusInfo(status: string): StatusInfo {
  switch (status) {
    case 'LOCKED':
      return { label: t("圈存中"), tone: 'info', hint: t("額度已從可用餘額保留，等待供應商回報用量。") }
    case 'SETTLED':
      return { label: t("已結算"), tone: 'success', hint: t("供應商已回報用量；實際用量已扣款，未用完的額度已釋放。") }
    case 'EXPIRED':
      return { label: t("已釋放"), tone: 'neutral', hint: t("結算期限內沒有任何結算，圈存全額回到可用餘額。") }
    case 'VOID':
      return { label: t("已沖銷"), tone: 'danger', hint: t("已在鏈下結算，但期限內始終無法上鏈，依規則沖銷，由供應商承擔（D22）。") }
    case 'DISPUTED':
      return { label: t("爭議中（舊部署）"), tone: 'warning', hint: t("舊部署的狀態；v3 的爭議不改變憑證狀態。") }
    default:
      return UNKNOWN
  }
}

/** 上鏈狀態（MacaroonTicket.onChainStatus）。 */
export function onChainStatusInfo(ticket: Pick<Ticket, 'status' | 'onChainStatus' | 'actualAmount'>): StatusInfo {
  switch (ticket.onChainStatus) {
    case 'POSTED':
      return { label: t("已上鏈"), tone: 'success', hint: t("這筆結算已寫入 Vault 的逐筆結算紀錄。") }
    case 'QUEUED':
      return { label: t("等待上鏈"), tone: 'warning', hint: t("Gateway 每小時把已結算的憑證逐筆送上鏈。") }
    case 'SENDING':
      return { label: t("上鏈中"), tone: 'warning', hint: t("結算交易已送出，等待確認。") }
    case 'VOID':
      return { label: t("不會上鏈"), tone: 'danger', hint: t("已超過結算期限仍未上鏈。") }
    case 'NONE':
      if (ticket.status === 'SETTLED' && parseAmount(ticket.actualAmount) === BigInt(0)) {
        return { label: t("不需上鏈"), tone: 'neutral', hint: t("用量為 0，鏈下全額釋放，不送鏈上結算（D15）。") }
      }
      if (ticket.status === 'LOCKED') return { label: t("尚未結算"), tone: 'neutral', hint: t("供應商回報後才會排入上鏈。") }
      if (ticket.status === 'EXPIRED') return { label: t("不需上鏈"), tone: 'neutral', hint: t("沒有用量，圈存已全額釋放。") }
      return { label: t("尚未上鏈"), tone: 'neutral', hint: '' }
    default:
      return UNKNOWN
  }
}

/**
 * 實際用量占上限的比例（0～100，四捨五入到整數）。
 * 用量未知（尚未回報）回傳 null；上限為 0 或格式錯誤也回傳 null。
 */
export function usagePercent(ticket: Pick<Ticket, 'actualAmount' | 'maxCapAmount'>): number | null {
  const actual = parseAmount(ticket.actualAmount)
  const cap = parseAmount(ticket.maxCapAmount)
  if (actual === null || cap === null || cap <= BigInt(0)) return null
  const scaled = (actual * BigInt(1000)) / cap // 千分比，避免浮點誤差
  const percent = Math.round(Number(scaled) / 10)
  return Math.max(0, Math.min(100, percent))
}

export interface TimeWindowParams {
  /** 回報寬限（秒），GET /meta params.reportGrace */
  reportGrace: number | null
  /** 結算寬限（秒），params.settlementGrace */
  settlementGrace: number | null
}

export type CredentialPhase =
  | { key: 'active'; until: number }
  | { key: 'report-grace'; until: number }
  | { key: 'settling'; until: number }
  | { key: 'closed' }
  | { key: 'unknown' }

/**
 * 憑證目前在時間線上的哪一段（規格 §3）。只依時間判斷，不代表結算是否完成。
 *   active        到期前：可以使用
 *   report-grace  到期後的回報寬限：供應商仍可向 Gateway 回報
 *   settling      回報寬限後到結算期限：只能上鏈結算，不能再回報
 *   closed        超過結算期限：不能再結算
 */
export function credentialPhase(
  ticket: Pick<Ticket, 'expiresAt' | 'settleDeadline'>,
  params: TimeWindowParams,
  nowSec: number
): CredentialPhase {
  const expiresAt = ticket.expiresAt
  if (expiresAt === null) return { key: 'unknown' }
  if (nowSec <= expiresAt) return { key: 'active', until: expiresAt }
  if (params.reportGrace !== null && nowSec <= expiresAt + params.reportGrace) {
    return { key: 'report-grace', until: expiresAt + params.reportGrace }
  }
  if (ticket.settleDeadline !== null) {
    return nowSec <= ticket.settleDeadline ? { key: 'settling', until: ticket.settleDeadline } : { key: 'closed' }
  }
  return { key: 'unknown' }
}

// ── 鏈上活動 ────────────────────────────────────────────────────────────────

export interface TxPresentation {
  label: string
  /** 對此地址的 Vault 餘額是增加、減少，或無法判斷 */
  direction: 'in' | 'out' | 'none'
  /** 對此地址有意義的金額（最小單位字串） */
  amount: string
  counterparty: string | null
}

/**
 * 鏈上交易對指定地址的意義。結算是同一筆事件：付款的使用者看到扣款（總額），
 * 收款的供應商看到入帳（扣除手續費後的淨額）。
 */
export function describeTx(tx: ChainTx, address: string): TxPresentation {
  const self = address.toLowerCase()
  const isUser = tx.userAddress?.toLowerCase() === self
  const isProvider = tx.providerAddress?.toLowerCase() === self
  switch (tx.type) {
    case 'DEPOSIT':
      return { label: t("入金"), direction: 'in', amount: tx.grossAmount, counterparty: null }
    case 'SETTLEMENT_ITEM':
      if (isProvider && !isUser) return { label: t("結算入帳"), direction: 'in', amount: tx.netAmount, counterparty: tx.userAddress }
      return { label: t("結算扣款"), direction: 'out', amount: tx.grossAmount, counterparty: tx.providerAddress }
    case 'USER_WITHDRAW':
      return { label: t("出金"), direction: 'out', amount: tx.grossAmount, counterparty: null }
    case 'PROVIDER_WITHDRAW':
      return { label: t("供應商出金"), direction: 'out', amount: tx.grossAmount, counterparty: null }
    case 'EXIT':
      return { label: t("Exit 領回"), direction: 'out', amount: tx.grossAmount, counterparty: null }
    default:
      return { label: t("其他事件"), direction: 'none', amount: tx.grossAmount, counterparty: null }
  }
}

export function txStatusInfo(status: string): StatusInfo {
  switch (status) {
    case 'SUCCESS':
      return { label: t("已確認"), tone: 'success', hint: t("已達 safe finality 並套用到帳本。") }
    case 'PENDING':
    case 'CONFIRMING':
      return { label: t("確認中"), tone: 'warning', hint: t("交易已送出或已上鏈，尚未達到 finality。") }
    case 'REVERTED':
      return { label: t("已撤銷"), tone: 'danger', hint: t("交易失敗，或所在區塊被重組；帳本已反向沖銷。") }
    case 'FAILED':
      return { label: t("失敗"), tone: 'danger', hint: t("交易沒有生效。") }
    default:
      return UNKNOWN
  }
}

// ── 時間 ────────────────────────────────────────────────────────────────────

const rtfCache = new Map<string, Intl.RelativeTimeFormat>()

/** 依目前介面語言取得相對時間格式器 */
function relativeFormatter(): Intl.RelativeTimeFormat | null {
  if (typeof Intl === 'undefined') return null
  const locale = getLang()
  let rtf = rtfCache.get(locale)
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
    rtfCache.set(locale, rtf)
  }
  return rtf
}

/** 「3 分鐘後」「2 小時前」（英文為 in 3 minutes、2 hours ago）。差距超過 7 天回傳 null（改顯示日期）。 */
export function relativeTime(targetSec: number, nowSec: number): string | null {
  const diff = targetSec - nowSec
  const abs = Math.abs(diff)
  const rtf = relativeFormatter()
  if (!rtf || abs > 7 * 86_400) return null
  if (abs < 60) return rtf.format(Math.round(diff), 'second')
  if (abs < 3_600) return rtf.format(Math.round(diff / 60), 'minute')
  if (abs < 86_400) return rtf.format(Math.round(diff / 3_600), 'hour')
  return rtf.format(Math.round(diff / 86_400), 'day')
}
