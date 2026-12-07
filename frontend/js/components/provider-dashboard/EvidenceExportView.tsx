'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 結算證據備份。
 *
 * 供應商在 Gateway 正常時把每張憑證的證據包（使用者授權簽名、Gateway 圈存附署、用量回報與結算附署）下載保存；
 * Gateway 停止服務後，仍可在結算期限前憑這些證據自行送鏈結算。只有 Gateway 在線時才拿得到的證據不算離線退路，
 * 所以這裡把整批證據存成本機檔案。正式環境建議由 Provider 參考實作（Backend/sdk/provider）在收到回報時自動保存。
 *
 * 檔案格式與取得方式見 libs/evidence-export.ts（settle402-evidence-export-v1，可直接交給 Backend/scripts/provider-settle.js）：
 * 游標分頁、每分鐘 50 次以下、429 等待後重試同一頁；簽名滿 4 分鐘時請錢包再簽一次（Gateway 的時間窗為 300 秒）。
 * 中途失敗、拒絕重簽或達到安全上限時檔案標示 complete=false，畫面不顯示「備份完成」，改提供「下載已取得的部分」。
 */
import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import PageHeader from '@/js/components/PageHeader'
import SelfSettleCard from '@/js/components/provider-dashboard/SelfSettleCard'
import ExitChallengeCard from '@/js/components/provider-dashboard/ExitChallengeCard'
import EnvironmentNotice, { ContractSourceNote } from '@/js/components/status/EnvironmentNotice'
import Notice from '@/js/components/status/Notice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import { describeApiError, toApiError } from '@/libs/api/errors'
import { fetchProviderEvidence } from '@/libs/api/funds'
import {
  EVIDENCE_FILTERS,
  buildEvidenceExport,
  collectEvidence,
  evidenceExportFilename,
  onChainStatusParam,
  type EvidenceCollection,
  type EvidenceFilter,
} from '@/libs/evidence-export'
import { formatDateTime } from '@/libs/format'
import { saveJsonFile, useAuthQuery } from '@/libs/hooks/useAuthQuery'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow } from '@/libs/hooks/useTxFlow'
import { FlowError } from '@/libs/onchain'
import { signatureTimestamp } from '@/libs/protocol'
import { sleep } from '@/libs/relay'
import { isUserRejection } from '@/libs/wallet-select'

const STEPS = lazy(() => ([
  { key: 'sign', label: t("簽署查詢授權") },
  { key: 'fetch', label: t("取得全部證據") },
  { key: 'save', label: t("存成檔案") },
]))

const LAST_EXPORT_KEY = 'settle402:evidence-last-export'

interface LastExport {
  at: number
  count: number
  account: string
  /** 舊紀錄沒有這個欄位：視為完整（舊版只在成功時記錄） */
  complete?: boolean
}

/** 匯出未完整時保留的資料，供「下載已取得的部分」使用 */
interface PartialExport {
  provider: string
  chainId: number
  vault: string
  filter: EvidenceFilter
  collection: EvidenceCollection
}

function readLast(account: string | null): LastExport | null {
  if (!account) return null
  try {
    const value = JSON.parse(window.localStorage.getItem(LAST_EXPORT_KEY) ?? 'null') as LastExport | null
    return value && value.account.toLowerCase() === account.toLowerCase() ? value : null
  } catch {
    return null
  }
}

function stopMessage(collection: EvidenceCollection): string {
  const fetched = t("已取得 {0}{1} 筆", collection.items.length, collection.totalItems !== null ? ` / ${collection.totalItems}` : '')
  switch (collection.stopReason) {
    case 'sign-rejected':
      return t("{0}。備份途中需要再確認一次簽名，但{1}；已取得的資料保留在下方。", fetched, isUserRejection(collection.error) ? t("你在錢包中取消了") : t("錢包沒有完成簽名"))
    case 'account-changed':
      return t("{0}。再次簽名時錢包換成了另一個帳戶，為了不把兩個供應商的證據混在同一個檔案而停止；已取得的資料屬於第一次簽名的帳戶。", fetched)
    case 'page-cap':
      return t("{0}。已達單次備份的安全上限，檔案不完整；請改用篩選分批備份，或改用付款中介層自動保存。", fetched)
    case 'error':
      return t("{0}。備份中斷（{1}）；已取得的資料保留在下方，可稍後重新備份。", fetched, describeApiError(toApiError(collection.error)))
    case 'done':
      return t("{0}。備份期間資料有變動，無法確認是否完整（舊版 Gateway 只支援頁碼分頁）；請再備份一次核對筆數。", fetched)
  }
}

export default function EvidenceExportView() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const signQuery = useAuthQuery(c.env)
  const flow = useTxFlow(STEPS)
  const [filter, setFilter] = useState<EvidenceFilter>('ALL')
  const [last, setLast] = useState<LastExport | null>(null)
  const [partial, setPartial] = useState<PartialExport | null>(null)

  const wallet = c.account.mode === 'wallet' ? c.address : null
  useEffect(() => setLast(readLast(wallet)), [wallet, flow.status])
  useEffect(() => setPartial(null), [wallet])

  const save = (data: PartialExport, complete: boolean) => {
    const exportedAt = new Date()
    const file = buildEvidenceExport({
      exportedAt,
      provider: data.provider,
      chainId: data.chainId,
      vault: data.vault,
      filter: data.filter,
      items: data.collection.items,
      totalItems: data.collection.totalItems,
      complete,
    })
    saveJsonFile(evidenceExportFilename(data.provider, exportedAt, complete), file)
    const record: LastExport = { at: exportedAt.getTime(), count: file.count, account: data.provider, complete }
    try {
      window.localStorage.setItem(LAST_EXPORT_KEY, JSON.stringify(record))
    } catch {
      // 只是記不住上次匯出時間
    }
    setLast(record)
    return file
  }

  const exportAll = () => {
    setPartial(null)
    void flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError(t("尚未取得部署資訊。"))
      const meta = c.env.meta
      const auth = await ctx.step('sign', () => signQuery('*'))
      const collection = await ctx.step('fetch', async () => {
        const result = await collectEvidence({
          fetchPage: (query, a) => fetchProviderEvidence(a.account, query, a),
          sign: () => signQuery('*'),
          initialAuth: auth,
          onChainStatus: onChainStatusParam(filter),
          sleep,
          now: Date.now,
          // 簽名的年齡以簽名內的 timestamp 對校正後的伺服器時間計算
          serverNowSec: () => signatureTimestamp(meta, Date.now()),
          onProgress: (p) => {
            const count = t("已取得 {0}{1} 筆", p.fetched, p.totalItems !== null ? ` / ${p.totalItems}` : '')
            ctx.detail(
              'fetch',
              p.resigning
                ? t("{0}；簽名快到期，請在錢包中再確認一次", count)
                : p.waitingSec !== undefined
                  ? t("{0}；請求過於頻繁，{1} 秒後繼續", count, p.waitingSec)
                  : count
            )
          },
        })
        if (!result.complete) {
          // 不完整：不自動存檔、不顯示「備份完成」，保留已取得的資料讓使用者自行決定是否下載
          setPartial({ provider: auth.account, chainId: meta.chainId, vault: meta.deployment.contracts.vault, filter, collection: result })
          throw new FlowError(t("備份沒有完成，檔案尚未儲存；可下載已取得的部分（見左側說明）。"))
        }
        return result
      })
      await ctx.step('save', async () => {
        const file = save({ provider: auth.account, chainId: meta.chainId, vault: meta.deployment.contracts.vault, filter, collection }, true)
        ctx.detail('save', t("備份完成：{0} 筆證據", file.count))
      })
    })
  }

  return (
    <>
      <PageHeader
        title={t("結算證據")}
        help="/docs/provider#earnings"
        description={t("Gateway 失聯時，可憑證據自行結算。")}
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <section className="card" aria-labelledby="export">
            <div className="card-header">
              <h2 id="export" className="card-title">
                {t("備份結算證據")}</h2>
              {last && (
                <span className="text-xs text-text-muted">
                  {t("上次備份 {0} · {1} 筆", formatDateTime(new Date(last.at)), last.count)}{last.complete === false ? t("（不完整）") : ''}
                </span>
              )}
            </div>
            <div className="card-body space-y-5">
              {gate.notice}
              <fieldset className="space-y-2">
                <legend className="label mb-1.5">{t("範圍")}</legend>
                {EVIDENCE_FILTERS.map((f) => (
                  <label key={f.value} className={`flex cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2.5 text-sm transition-colors ${filter === f.value ? 'bg-brand-soft' : 'bg-surface-subtle hover:bg-surface-muted'}`}>
                    <input type="radio" name="filter" checked={filter === f.value} onChange={() => setFilter(f.value)} disabled={flow.busy} />
                    {f.label}
                  </label>
                ))}
              </fieldset>
              {filter !== 'ALL' && (
                <p className="text-xs text-amber-800">
                  {t("篩選備份時，憑證在它所在的那一頁讀過之後才變成符合條件的狀態，就不會出現在檔案中。要完整備份請選「全部」。")}</p>
              )}
              <p className="text-xs text-text-muted">
                {t("簽名的有效時間是 5 分鐘；資料多、備份超過 4 分鐘時，會請你在錢包中再確認一次簽名。拒絕時已取得的資料會保留，可下載已取得的部分。")}</p>
              <p className="text-xs text-text-muted">{t("檔案只存在你的電腦，請妥善保管；Gateway 停機時，可用下方的「以證據檔自行結算」，或交給付款中介層的自行結算功能（見整合教學）。")}</p>
              <button type="button" className="btn-primary" onClick={exportAll} disabled={!gate.ok || flow.busy}>
                <Download size={16} aria-hidden />
                {flow.busy ? t("處理中…") : t("簽名並備份")}
              </button>
              {partial && !flow.busy && (
                <Notice tone="warning" title={t("備份沒有完成，檔案尚未儲存")}>
                  <p>{stopMessage(partial.collection)}</p>
                  <button
                    type="button"
                    className="btn-secondary btn-sm mt-2"
                    onClick={() => save(partial, false)}
                    disabled={partial.collection.items.length === 0}
                  >
                    <Download size={14} aria-hidden />
                    {t("下載已取得的部分（{0} 筆，標示為不完整）", partial.collection.items.length)}
                  </button>
                </Notice>
              )}
            </div>
          </section>

          <aside className="space-y-4">
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} />
            </div>
          </aside>
        </div>

        <SelfSettleCard />
        <ExitChallengeCard />
        <ContractSourceNote result={c.envResult} />
      </div>
    </>
  )
}
