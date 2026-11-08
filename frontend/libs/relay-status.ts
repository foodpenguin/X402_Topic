import { t } from '@/libs/i18n'
/**
 * 代送請求的階段與說明（FE-REQ-06；規格 v3 §13.4）。純函式，可直接以 node 測試。
 *
 * Gateway 的 status 只描述代送交易本身：QUEUED → SENT → CONFIRMED（1 個確認；finalized 為 true 才是已達 finality）；
 * FAILED、EXPIRED、CANCELLED 都表示授權沒有被使用、資金沒有變動。CONFIRMED 也不代表帳本已更新：
 *   入金（DEPOSIT）看 credit.ledgerApplied；
 *   跨鏈燒毀（BURN）看 burn.crossChainDepositId（燒毀確認後由來源鏈監看建立跨鏈入金，之後到帳在跨鏈入金頁追蹤）；
 *   出金（WITHDRAW）看 withdrawal.status（USED 為已放款）。
 * 這裡把兩者合成一個畫面用的階段；只有「完成」與三個失敗終態不再需要追蹤。
 */
import type { RelayRequest } from './api/funds'
import type { Tone } from './credentials'

export type RelayPhase =
  /** 已受理，等待送出 */
  | 'queued'
  /** 已送出，等待確認 */
  | 'sent'
  /** 已確認，等待 finality（仍可能因重組退回排隊，由 Gateway 以同一份授權重送） */
  | 'confirming'
  /** 交易已達 finality，Gateway 帳本或後續流程尚未完成 */
  | 'syncing'
  | 'done'
  | 'failed'
  | 'expired'
  | 'cancelled'
  /** 不認得的狀態：照常追蹤，不當成完成 */
  | 'unknown'

const ACTIVE: readonly RelayPhase[] = ['queued', 'sent', 'confirming', 'syncing', 'unknown']

export function relayPhase(r: Pick<RelayRequest, 'kind' | 'status' | 'finalized' | 'credit' | 'withdrawal' | 'burn'>): RelayPhase {
  switch (r.status) {
    case 'QUEUED':
      return 'queued'
    case 'SENT':
      return 'sent'
    case 'FAILED':
      return 'failed'
    case 'EXPIRED':
      return 'expired'
    case 'CANCELLED':
      return 'cancelled'
    case 'CONFIRMED':
      break
    default:
      return 'unknown'
  }
  if (!r.finalized) return 'confirming'
  switch (r.kind) {
    case 'DEPOSIT':
      return r.credit?.ledgerApplied ? 'done' : 'syncing'
    case 'BURN':
      return r.burn?.crossChainDepositId ? 'done' : 'syncing'
    case 'WITHDRAW':
      return r.withdrawal?.status === 'USED' ? 'done' : 'syncing'
    default:
      return 'done'
  }
}

/** 還需要追蹤（未完成也不是失敗終態） */
export function isRelayActive(phase: RelayPhase): boolean {
  return ACTIVE.includes(phase)
}

export function relayKindText(kind: string): string {
  switch (kind) {
    case 'DEPOSIT':
      return t("免 gas 入金")
    case 'BURN':
      return t("跨鏈燒毀（免 gas）")
    case 'WITHDRAW':
      return t("代送出金")
    default:
      return kind
  }
}

export function relayPhaseView(phase: RelayPhase, kind: string): { tone: Tone; label: string } {
  switch (phase) {
    case 'queued':
      return { tone: 'info', label: t("排隊中") }
    case 'sent':
      return { tone: 'info', label: t("已送出，等待確認") }
    case 'confirming':
      return { tone: 'warning', label: t("已確認，等待最終確定") }
    case 'syncing':
      return {
        tone: 'warning',
        label: kind === 'BURN' ? t("已燒毀，等待建立跨鏈入金") : kind === 'WITHDRAW' ? t("交易已生效，等待出金紀錄更新") : t("交易已生效，等待 Gateway 入帳"),
      }
    case 'done':
      return { tone: 'success', label: kind === 'BURN' ? t("已燒毀，到帳見跨鏈入金") : kind === 'WITHDRAW' ? t("已放款") : t("已入帳") }
    case 'failed':
      return { tone: 'danger', label: t("未成功，資金沒有變動") }
    case 'expired':
      return { tone: 'neutral', label: t("授權已過期，資金沒有變動") }
    case 'cancelled':
      return { tone: 'neutral', label: t("授權已取消，資金沒有變動") }
    case 'unknown':
      return { tone: 'warning', label: t("狀態未知") }
  }
}

/** 出金代送的出金紀錄若需要人工處理，另外提示 */
export function relayNeedsReview(r: Pick<RelayRequest, 'withdrawal'>): boolean {
  return r.withdrawal?.status === 'NEEDS_REVIEW'
}
