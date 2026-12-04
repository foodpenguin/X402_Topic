'use client'
import { t } from '@/libs/i18n'

/**
 * 已註冊供應商的商家資料：顯示現行資料、編輯（簽 version = 現行 + 1 後送出），
 * 以及簽好但尚未送達 Gateway 的資料的「重新送出」。流程與草稿規則見 libs/hooks/useProviderProfileFlow.ts。
 *
 * 狀態：簽名中、送出中、成功、失敗（含原因）都在這裡或右側的進度欄呈現。
 * 沒有商家資料的供應商直接顯示填寫表單，版本從 1 起算（Gateway 有舊資料時接著往上）。
 * 現行資料讀 GET /providers/{address}/profile，不依賴 Indexer 鏡像；讀取失敗時顯示錯誤與重試，不當成「沒有資料」。
 */
import { PenLine, RotateCw, Send, Trash2 } from 'lucide-react'
import ProviderProfileForm from '@/js/components/provider-dashboard/ProviderProfileForm'
import { ClampedText, Website } from '@/js/components/providers/ProfileText'
import Notice from '@/js/components/status/Notice'
import { StatusBadge } from '@/js/components/ui/primitives'
import type { MerchantProfile } from '@/libs/api/types'
import { dateFromUnixSeconds, formatDateTime, formatUsdc } from '@/libs/format'
import type { useProviderProfileFlow } from '@/libs/hooks/useProviderProfileFlow'
import type { DataView } from '@/libs/data-view'

type ProfileFlow = ReturnType<typeof useProviderProfileFlow>

export default function ProviderProfileCard({
  profileFlow,
  view,
  current,
  retry,
  canAct,
  gateNotice,
  busy,
}: {
  profileFlow: ProfileFlow
  /** GET /providers/{address}/profile 的查詢狀態 */
  view: DataView<unknown>
  /** 現行商家資料：null 沒有；undefined 還不知道 */
  current: MerchantProfile | null | undefined
  retry: () => void
  /** 錢包可以簽名（閘門通過） */
  canAct: boolean
  gateNotice: React.ReactNode
  /** 任何流程（註冊交易、更新、商家資料）進行中 */
  busy: boolean
}) {
  const { form, setForm, validation, serverProblem, notice, editing, lastVersion, pending, flow } = profileFlow
  const errors = validation.ok ? {} : validation.errors
  const showForm = editing || current === null
  const known = current !== undefined
  const sending = flow.busy

  return (
    <section className="card" aria-labelledby="merchant-profile">
      <div className="card-header">
        <h2 id="merchant-profile" className="card-title">
          {t("商家資料")}</h2>
        {current ? <StatusBadge tone="success">{t("版本 {0}", current.version)}</StatusBadge> : current === null ? <StatusBadge tone="neutral">{t("資料未填")}</StatusBadge> : null}
      </div>
      <div className="card-body space-y-5">
        {pending && (
          <Notice
            tone="warning"
            title={t("商家資料（版本 {0}）已簽名，還沒送到 Gateway", pending.fields.version)}
            action={
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-primary btn-sm" onClick={() => void profileFlow.resubmit()} disabled={busy || !canAct}>
                  <RotateCw size={14} aria-hidden />
                  {sending ? t("送出中…") : t("重新送出")}
                </button>
                <button type="button" className="btn-secondary btn-sm" onClick={profileFlow.discard} disabled={busy}>
                  <Trash2 size={14} aria-hidden />
                  {t("捨棄")}
                </button>
              </div>
            }
          >
            <p>{t("資料已簽好並保存在這個瀏覽器，重新送出不需要再簽名。")}</p>
          </Notice>
        )}

        {notice && <Notice tone="warning">{notice}</Notice>}

        {flow.status === 'done' && lastVersion !== null && !pending && (
          <Notice tone="info">{t("商家資料已更新（版本 {0}），供應商目錄會顯示新內容。", lastVersion)}</Notice>
        )}

        {view.state === 'error' && !known && (
          <Notice
            tone="error"
            title={t("無法讀取目前的商家資料")}
            action={
              <button type="button" className="btn-secondary btn-sm" onClick={retry}>
                {t("重試")}</button>
            }
          />
        )}
        {(view.state === 'loading' || (view.state === 'idle' && !known)) && <div className="skeleton h-24 w-full" aria-busy="true" />}

        {current && !showForm && (
          <>
            <div className="space-y-4">
              <div>
                <p className="label">{t("商家名稱")}</p>
                <p className="mt-0.5 break-words text-base font-bold text-ink">{current.name}</p>
              </div>
              <div>
                <p className="label">{t("服務說明")}</p>
                <div className="mt-0.5">
                  <ClampedText text={current.description} />
                </div>
              </div>
              <dl className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
                <div className="min-w-0">
                  <dt className="label">{t("參考單價")}</dt>
                  <dd className="mt-0.5 text-sm text-ink">
                    <span className="font-mono tabular-nums">{t("{0} USDC／次", formatUsdc(current.refPrice) ?? '—')}</span>
                    <span className="block text-xs text-text-muted">{t("只供參考，實際收費以供應商回應為準。")}</span>
                  </dd>
                </div>
                {current.website !== '' && (
                  <div className="min-w-0">
                    <dt className="label">{t("官網")}</dt>
                    <dd className="mt-0.5 text-sm text-ink">
                      <Website value={current.website} />
                    </dd>
                  </div>
                )}
                {current.priceNote !== '' && (
                  <div className="min-w-0 md:col-span-2">
                    <dt className="label">{t("計價說明")}</dt>
                    <dd className="mt-0.5 whitespace-pre-line break-words text-sm text-ink">{current.priceNote}</dd>
                  </div>
                )}
              </dl>
              <p className="text-xs text-text-muted">
                {t("簽署時間 {0}。這份資料公開，由你的錢包簽名，未經審核。", formatDateTime(dateFromUnixSeconds(current.issuedAt)) ?? '—')}</p>
            </div>
            {gateNotice}
            <div>
              <button type="button" className="btn-secondary btn-sm" onClick={profileFlow.startEdit} disabled={busy || !canAct}>
                <PenLine size={14} aria-hidden />
                {t("編輯")}</button>
            </div>
          </>
        )}

        {showForm && known && (
          <>
            {current === null && (
              <Notice tone="info">
                <p>{t("這個供應商還沒有商家資料。填寫並簽名後，供應商目錄才會顯示名稱、說明與參考單價。")}</p>
              </Notice>
            )}
            <ProviderProfileForm idPrefix="profile" values={form} onChange={setForm} errors={errors} serverProblem={serverProblem} disabled={busy} />
            {gateNotice}
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-primary" onClick={() => void profileFlow.submit()} disabled={!canAct || busy || !validation.ok}>
                <Send size={16} aria-hidden />
                {sending ? t("處理中…") : t("簽名並送出")}
              </button>
              {current && (
                <button type="button" className="btn-secondary" onClick={profileFlow.cancelEdit} disabled={busy}>
                  {t("取消")}</button>
              )}
            </div>
            <p className="text-xs text-text-muted">{t("送出的版本是 {0}。", profileFlow.nextVersion)}</p>
          </>
        )}
      </div>
    </section>
  )
}
