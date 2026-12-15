'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 單一供應商的完整資料（GET /providers/{address}）：供應商頁的右欄，也用在支出委託的「選擇供應商」視窗。
 * 商家資料（名稱、說明、參考單價、官網）是供應商自己寫的不可信文字：只當成純文字顯示（React 預設轉義，不用 innerHTML），
 * 過長的說明收合；官網只有通過 https 驗證（safeWebsite）才做成連結。endpointUrl 由供應商自填，只顯示文字、不做成連結。
 * 參考單價只供參考，實際收費以供應商的 402 回應為準；是否接受自主付款同樣只作顯示（見 DelegationBadge）。
 */
import type { ReactNode } from 'react'
import { Server } from 'lucide-react'
import { DelegationBadge, delegationNote } from '@/js/components/providers/DelegationBadge'
import { ClampedText, Website } from '@/js/components/providers/ProfileText'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { AddressText, CopyButton, EmptyState, StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { isProviderNotRegistered } from '@/libs/api/errors'
import type { ProviderSummary } from '@/libs/api/types'
import { chainDisplayName } from '@/libs/chains'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, hostnameFromEndpoint } from '@/libs/format'
import { useProviderProfile } from '@/libs/hooks/useGatewayQueries'
import { providerTitle } from '@/libs/provider-display'

/** 沒有商家資料的徽章（標題改用端點主機名或位址） */
function MissingBadge() {
  return (
    <StatusBadge tone="neutral" title={t("這個供應商還沒有填寫商家資料")}>
      {t("資料未填")}</StatusBadge>
  )
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 border-b-2 border-dashed border-line py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <dt className="label">{label}</dt>
      <dd className="min-w-0 text-sm text-ink sm:text-right">{children}</dd>
    </div>
  )
}

export default function ProviderDetail({
  address,
  scope,
  preview,
  embedded = false,
  actions,
}: {
  address: string
  scope: Parameters<typeof useProviderProfile>[0]
  preview: ProviderSummary | null
  /** 嵌在其他畫面（選擇供應商視窗）：不顯示底部的使用說明 */
  embedded?: boolean
  /** 標題下方的動作（例如「加入支出委託」） */
  actions?: ReactNode
}) {
  const profileQuery = useProviderProfile(scope, address)
  const view = profileQuery.view

  if (view.state === 'loading' || view.state === 'idle') {
    // 已經從清單知道的資料先顯示，詳情載入完才補上其餘欄位，切換時右側不會是空白
    return (
      <div aria-busy="true">
        {preview ? (
          <div className="flex items-start gap-4 p-6">
            <AddressAvatar address={preview.address} size={40} />
            <div className="min-w-0 flex-1 space-y-1">
              <h2 className="min-w-0 break-words text-lg font-bold text-ink">{providerTitle(preview)}</h2>
              <AddressText address={preview.address} full />
              {preview.profile && <p className="line-clamp-3 break-words pt-1 text-sm text-text-secondary">{preview.profile.description}</p>}
            </div>
          </div>
        ) : (
          <div className="space-y-2 p-6">
            <div className="skeleton h-6 w-48 !bg-line" />
            <div className="skeleton h-4 w-72 max-w-full !bg-line" />
          </div>
        )}
        <div className="space-y-3 px-6 pb-6">
          <p className="text-xs text-text-muted" role="status">{t("正在載入詳細資料…")}</p>
          <div className="skeleton h-24 w-full !bg-line" />
          <div className="skeleton h-32 w-full !bg-line" />
        </div>
      </div>
    )
  }
  if (view.state === 'error') {
    return (
      <div className="p-6">
        {isProviderNotRegistered(view.error) ? (
          <EmptyState icon={<Server size={18} />} title={t("找不到這個供應商")}>
            {tn("{0} 沒有註冊，或已解除質押。", <span className="break-all font-mono text-xs">{address}</span>)}
          </EmptyState>
        ) : (
          <QueryFootnote view={view} retry={profileQuery.retry} />
        )}
      </div>
    )
  }

  const p = view.data
  const host = hostnameFromEndpoint(p.endpointUrl)
  const cooldown = dateFromUnixSeconds(p.cooldownEnd)
  const profile = p.profile
  const refPrice = profile ? formatUsdc(profile.refPrice) : null
  return (
    <div className="animate-in">
      <div className="flex items-start gap-4 p-6">
        <AddressAvatar address={p.address} size={40} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words text-lg font-bold text-ink">{providerTitle(p)}</h2>
            {!profile && <MissingBadge />}
            {p.isActive ? (
              <StatusBadge tone="success" title={t("已質押註冊，可接受新憑證")}>
                {t("已質押")}</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">{t("未接受新憑證")}</StatusBadge>
            )}
            <DelegationBadge delegation={p.delegation} />
            {p.pubKey && (
              <StatusBadge tone="neutral" title={t("已登記端對端加密公鑰：使用者可以把傳給供應商的內容加密（選用功能，與付款無關）")}>
                {t("支援加密")}</StatusBadge>
            )}
          </div>
          <AddressText address={p.address} full />
          {actions && <div className="flex flex-wrap items-center gap-2 pt-2">{actions}</div>}
        </div>
      </div>

      {profile && (
        <div className="px-6 pb-4">
          <ClampedText text={profile.description} />
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 px-6">
        <div className="brackets rounded-[14px] bg-ink-soft p-4 text-cream sm:p-5">
          <p className="whitespace-nowrap font-pixel text-[11px] text-marigold">
            <span className="hidden sm:inline" aria-hidden>STAKE · </span>
            {t("質押")}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
            <Usdc value={p.stakeAmount} />
          </p>
          <p className="mt-1 text-xs text-on-dark">{t("爭議退款不足時由質押補足")}</p>
        </div>
        <div className="rounded-[14px] bg-surface-muted p-4 sm:p-5">
          <p className="whitespace-nowrap font-pixel text-[11px] text-text-muted">
            <span className="hidden sm:inline" aria-hidden>EARNED · </span>
            {t("累計收益")}
          </p>
          <p className="stat-value mt-1">
            <Usdc value={p.totalEarned} />
          </p>
          <p className="mt-1 text-xs text-text-muted">{t("含尚未上鏈的部分")}</p>
        </div>
      </div>

      <dl className="px-6 py-2">
        {profile && (
          <>
            <Detail label={t("參考單價")}>
              <span className="font-mono tabular-nums">{t("{0} USDC／次", refPrice ?? '—')}</span>
              <span className="mt-0.5 block text-xs text-text-muted">{t("只供參考，實際收費以供應商回應為準。")}</span>
            </Detail>
            {profile.priceNote !== '' && (
              <Detail label={t("計價說明")}>
                <span className="block whitespace-pre-line break-words">{profile.priceNote}</span>
              </Detail>
            )}
            {profile.website !== '' && (
              <Detail label={t("官網")}>
                <Website value={profile.website} />
              </Detail>
            )}
          </>
        )}
        <Detail label={t("自主付款")}>
          <DelegationBadge delegation={p.delegation} />
          <span className="mt-0.5 block text-xs text-text-muted">{delegationNote(p.delegation)}</span>
        </Detail>
        <Detail label={t("服務端點")}>
          {host ? (
            <span className="inline-flex items-center gap-1">
              <span className="break-all font-mono text-[0.8125rem]">{p.endpointUrl}</span>
              <CopyButton value={p.endpointUrl} label={t("複製端點")} />
            </span>
          ) : (
            <span className="text-text-muted">{t("端點格式無效")}</span>
          )}
        </Detail>
        <Detail label={t("網路")}>{p.supportedChains.map((id) => chainDisplayName(id)).join(t("、")) || '—'}</Detail>
        <Detail label={t("註冊時間")}>{formatDateTime(dateFromUnixSeconds(p.registeredAt)) ?? '—'}</Detail>
        <Detail label={t("進行中的爭議")}>
          {p.activeDisputeCount === null ? (
            '—'
          ) : p.activeDisputeCount > 0 ? (
            <StatusBadge tone="warning">{t("{0} 件", p.activeDisputeCount)}</StatusBadge>
          ) : (
            <span className="text-text-secondary">{t("無")}</span>
          )}
        </Detail>
        {cooldown && <Detail label={t("解質押冷卻至")}>{formatDateTime(cooldown)}</Detail>}
      </dl>

      {profile ? (
        <p className="px-6 pb-3 text-2xs text-text-muted">
          {t("商家資料由供應商自己填寫並以錢包簽名（版本 {0}，{1}）。", profile.version, formatDateTime(dateFromUnixSeconds(profile.issuedAt)) ?? '—')}</p>
      ) : (
        <p className="px-6 pb-3 text-2xs text-text-muted">{t("這個供應商還沒有填寫商家資料。")}</p>
      )}

      {!embedded && (
        <div className="border-t-2 border-dashed border-line bg-surface-subtle px-6 py-4 text-xs text-text-secondary">
          {t("使用這個供應商：AI 代理向 Gateway 取得付給這個地址的支付憑證後，直接呼叫供應商的端點，請求內容不經過 Gateway。「已質押」只代表已質押註冊，服務品質與商家資料都沒有經過審核。")}</div>
      )}
    </div>
  )
}
