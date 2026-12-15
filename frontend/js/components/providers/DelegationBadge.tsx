'use client'
import { t } from '@/libs/i18n'

/**
 * 供應商是否接受委託憑證（Claude 自主付款的前提）。資料來自 Gateway（ProviderDelegation）：
 * 付款設定有宣告 → 支援；明確沒有宣告 → 不支援；讀不到付款設定時依實際的委託收款紀錄，兩者都沒有 → 未確認。
 * 只作顯示：實際以 Claude 呼叫時供應商的 402 回應為準（quote_call 會回報）。
 */
import { StatusBadge } from '@/js/components/ui/primitives'
import type { ProviderDelegation } from '@/libs/api/types'
import { dateFromUnixSeconds, formatDateTime } from '@/libs/format'

export function DelegationBadge({ delegation }: { delegation: ProviderDelegation }) {
  switch (delegation.status) {
    case 'supported':
      return (
        <StatusBadge tone="success" title={delegation.declared ? t("供應商的付款設定宣告接受支出委託") : t("曾以支出委託收款")}>
          {t("支援自主付款")}
        </StatusBadge>
      )
    case 'unsupported':
      return (
        <StatusBadge tone="warning" title={t("供應商沒有宣告接受支出委託：Claude 每次付款都要你核准")}>
          {t("不支援自主付款")}
        </StatusBadge>
      )
    default:
      return (
        <StatusBadge tone="neutral" title={t("讀不到供應商的付款設定，也沒有委託收款紀錄")}>
          {t("自主付款未確認")}
        </StatusBadge>
      )
  }
}

/** 明細用的說明：依據哪一種資料、什麼時候 */
export function delegationNote(d: ProviderDelegation): string {
  const checked = formatDateTime(dateFromUnixSeconds(d.checkedAt)) ?? '—'
  const paid = formatDateTime(dateFromUnixSeconds(d.lastDelegatedPaymentAt))
  if (d.declared === true) return t("付款設定宣告接受（{0} 讀取）。", checked)
  if (d.declared === false) {
    return paid ? t("付款設定沒有宣告接受（{0} 讀取）；以前曾以委託收款（{1}）。", checked, paid) : t("付款設定沒有宣告接受（{0} 讀取）。", checked)
  }
  if (paid) return t("讀不到付款設定；最近一次以委託收款：{0}。", paid)
  return t("讀不到付款設定，也沒有委託收款紀錄。")
}
