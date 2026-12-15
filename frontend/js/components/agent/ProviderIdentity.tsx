'use client'
import { t } from '@/libs/i18n'

/**
 * 政策裡一個供應商的身分：名稱、白名單暱稱、端點主機名、短地址（完整版另有質押與參考價）。
 * 已在載入的清單（白名單＋目錄第一頁＋名稱搜尋結果）中的直接顯示；不在的才以 GET /providers/{address} 逐一查詢：
 *   查到 → 顯示 Gateway 的資料（未啟用的另外標示）；404（未註冊）→ 標「未註冊」；其他錯誤 → 標「讀不到資料」。
 * 目錄還在載入時不逐一查詢（載入後多半就在清單裡），只顯示「查詢中…」。
 * 不接受支出委託的供應商另外標示（選了也無法自主付款）。名稱與端點是供應商自己寫的不可信文字，只當純文字顯示。
 */
import { isProviderNotRegistered } from '@/libs/api/errors'
import type { ProviderDelegation } from '@/libs/api/types'
import { formatUsdc, hostnameFromEndpoint, shortAddress } from '@/libs/format'
import { useProviderProfile } from '@/libs/hooks/useGatewayQueries'
import type { ProviderChoice } from '@/libs/mandate-providers'
import { providerTitle } from '@/libs/provider-display'
import type { DeploymentScope } from '@/libs/query-keys'

export interface ChoiceDetails {
  title: string
  host: string | null
  stake: string | null
  refPrice: string | null
  delegation: ProviderDelegation | null
  /** 狀態標記（警示色）；沒有為 null */
  flag: string | null
  /** 補充說明（一般色）；沒有為 null */
  note: string | null
}

/** 一個可選項目要顯示的資料：在清單中的直接用，不在的向 Gateway 查詢（目錄載入中不查） */
export function useChoiceDetails(choice: ProviderChoice, scope: DeploymentScope | null, directoryLoading: boolean): ChoiceDetails {
  const lookup = !choice.listed && !directoryLoading
  const view = useProviderProfile(lookup ? scope : null, choice.address).view
  const base: ChoiceDetails = { title: choice.title, host: null, stake: null, refPrice: null, delegation: null, flag: null, note: null }
  if (choice.listed) {
    return { title: choice.title, host: choice.host, stake: choice.stake, refPrice: choice.refPrice, delegation: choice.delegation, flag: null, note: null }
  }
  if (!lookup) return { ...base, note: t("查詢中…") }
  if (view.state === 'ready') {
    const p = view.data
    return {
      title: providerTitle(p),
      host: hostnameFromEndpoint(p.endpointUrl),
      stake: p.stakeAmount,
      refPrice: p.profile ? p.profile.refPrice : null,
      delegation: p.delegation,
      flag: p.isActive ? null : t("未啟用"),
      note: null,
    }
  }
  if (view.state === 'error') return isProviderNotRegistered(view.error) ? { ...base, flag: t("未註冊的供應商") } : { ...base, note: t("資料讀不到") }
  return { ...base, note: view.state === 'loading' ? t("查詢中…") : null }
}

export function ChoiceBody({ choice, shown, compact = false }: { choice: ProviderChoice; shown: ChoiceDetails; compact?: boolean }) {
  return (
    <span className="block min-w-0" title={choice.address}>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-medium text-ink">{shown.title}</span>
        {choice.nickname !== null && choice.nickname !== shown.title && <span className="badge-brand">{choice.nickname !== '' ? t("白名單：{0}", choice.nickname) : t("白名單")}</span>}
        {shown.flag && <span className="badge-warning">{shown.flag}</span>}
        {shown.delegation?.status === 'unsupported' && <span className="badge-warning">{t("不支援自主付款")}</span>}
      </span>
      <span className="block text-xs text-text-muted">
        {shown.host && <span>{shown.host} · </span>}
        <span className="font-mono">{shortAddress(choice.address)}</span>
        {!compact && shown.stake !== null && <span> · {t("質押 {0} USDC", formatUsdc(shown.stake) ?? '—')}</span>}
        {!compact && shown.refPrice !== null && <span> · {t("參考價 {0} USDC", formatUsdc(shown.refPrice) ?? '—')}</span>}
        {shown.note && <span> · {shown.note}</span>}
      </span>
    </span>
  )
}

export default function ProviderIdentity({
  choice,
  scope,
  directoryLoading,
  compact = false,
}: {
  choice: ProviderChoice
  scope: DeploymentScope | null
  /** 目錄還在載入：不逐一查詢 */
  directoryLoading: boolean
  /** 精簡（政策摘要用）：不顯示質押與參考價 */
  compact?: boolean
}) {
  const shown = useChoiceDetails(choice, scope, directoryLoading)
  return <ChoiceBody choice={choice} shown={shown} compact={compact} />
}
