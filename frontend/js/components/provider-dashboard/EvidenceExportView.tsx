'use client'

/**
 * 結算證據備份（規格 v3 §3、§11「Gateway 失聯」）。
 *
 * 供應商在 Gateway 正常時把每張憑證的證據包（使用者授權簽名、Gateway 圈存附署、用量回報與結算附署）下載保存；
 * Gateway 停止服務後，仍可在結算期限前憑這些證據自行送鏈結算。只有 Gateway 在線時才拿得到的證據不算離線退路，
 * 所以這裡把整批證據存成本機檔案。正式環境建議由 Provider 參考實作（Backend/sdk/provider）在收到回報時自動保存。
 *
 * 查詢需要供應商本人簽署 AuthQuery（macaroonId = "*"）；同一份簽名在 Gateway 的時間窗內用於所有分頁。
 */
import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Archive, Download } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import FlowSteps from '@/js/components/tx/FlowSteps'
import { fetchProviderEvidence, type EvidencePage } from '@/libs/api/funds'
import { formatDateTime } from '@/libs/format'
import { saveJsonFile, useAuthQuery } from '@/libs/hooks/useAuthQuery'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow } from '@/libs/hooks/useTxFlow'
import { FlowError } from '@/libs/onchain'

const STEPS = [
  { key: 'sign', label: '簽署查詢授權（AuthQuery，不涉及資金）' },
  { key: 'fetch', label: '向 Gateway 取得全部證據（每頁 50 筆）' },
  { key: 'save', label: '存成本機檔案' },
]

const FILTERS = [
  { value: '', label: '全部（圈存中與已結算）' },
  { value: 'QUEUED', label: '等待上鏈' },
  { value: 'NONE', label: '尚未進入上鏈佇列' },
] as const

const LAST_EXPORT_KEY = 'settle402:evidence-last-export'
const MAX_PAGES = 200

interface LastExport {
  at: number
  count: number
  account: string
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

export default function EvidenceExportView() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const signQuery = useAuthQuery(c.env)
  const flow = useTxFlow(STEPS)
  const [filter, setFilter] = useState('')
  const [last, setLast] = useState<LastExport | null>(null)

  const wallet = c.account.mode === 'wallet' ? c.address : null
  useEffect(() => setLast(readLast(wallet)), [wallet, flow.status])

  const exportAll = () =>
    flow.run(async (ctx) => {
      if (c.env.status !== 'ready') throw new FlowError('尚未取得部署資訊。')
      const meta = c.env.meta
      const auth = await ctx.step('sign', () => signQuery('*'))
      const items: EvidencePage['data'] = []
      await ctx.step('fetch', async () => {
        let page = 1
        let total = 1
        do {
          const res = await fetchProviderEvidence(auth.account, { page, onChainStatus: filter || undefined }, auth)
          items.push(...res.data)
          total = res.pagination.totalPages
          ctx.detail('fetch', `已取得 ${items.length} / ${res.pagination.totalItems} 筆`)
          page += 1
        } while (page <= total && page <= MAX_PAGES)
      })
      await ctx.step('save', async () => {
        const exportedAt = new Date()
        const file = {
          format: 'settle402-evidence-export-v1',
          exportedAt: exportedAt.toISOString(),
          provider: auth.account,
          chainId: meta.chainId,
          vault: meta.deployment.contracts.vault,
          filter: filter || 'ALL',
          count: items.length,
          items,
        }
        const stamp = exportedAt.toISOString().slice(0, 19).replace(/[:T]/g, '-')
        saveJsonFile(`settle402-evidence-${auth.account.slice(0, 10)}-${stamp}.json`, file)
        const record: LastExport = { at: exportedAt.getTime(), count: items.length, account: auth.account }
        try {
          window.localStorage.setItem(LAST_EXPORT_KEY, JSON.stringify(record))
        } catch {
          // 只是記不住上次匯出時間
        }
        ctx.detail('save', `${items.length} 筆證據`)
      })
    })

  return (
    <>
      <PageHeader
        eyebrow="供應商"
        title="結算證據"
        description="在 Gateway 正常時備份證據；Gateway 失聯時，你仍可在結算期限前憑證據自行送鏈結算。"
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} walletNotice={false} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <section className="card" aria-labelledby="export">
            <div className="card-header">
              <h2 id="export" className="card-title">
                匯出證據
              </h2>
              {last && (
                <span className="text-xs text-text-muted">
                  上次匯出 {formatDateTime(new Date(last.at))} · {last.count} 筆
                </span>
              )}
            </div>
            <div className="card-body space-y-5">
              {gate.notice}
              <fieldset className="space-y-2">
                <legend className="label mb-1.5">範圍</legend>
                {FILTERS.map((f) => (
                  <label key={f.value} className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm ${filter === f.value ? 'border-ink' : 'border-line'}`}>
                    <input type="radio" name="filter" checked={filter === f.value} onChange={() => setFilter(f.value)} disabled={flow.busy} />
                    {f.label}
                  </label>
                ))}
              </fieldset>
              <div className="rounded-lg bg-surface-subtle px-4 py-3 text-xs text-text-secondary">
                每筆證據包含：使用者的 LockAuthorization 簽名、Gateway 圈存附署、你簽的 UsageReport，以及（若有）Gateway 結算附署。
                檔案只存在你的電腦，請妥善保管；任何取得檔案的人都能代為送出結算，但款項只會進入你的 Vault 帳戶。
              </div>
              <button type="button" className="btn-primary" onClick={exportAll} disabled={!gate.ok || flow.busy}>
                <Download size={16} aria-hidden />
                {flow.busy ? '處理中…' : '簽名並匯出'}
              </button>
            </div>
          </section>

          <aside className="space-y-4">
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">進度</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} />
            </div>
            <div className="card card-body space-y-2 text-xs text-text-secondary">
              <p className="flex items-center gap-2 font-medium text-ink">
                <Archive size={14} aria-hidden />
                用證據自行結算
              </p>
              <p>到期後 2 小時內需附 Gateway 結算附署；2～4 小時之間，只需使用者授權、圈存附署與你的簽名即可自行送鏈。超過 4 小時不能再結算。</p>
              <p>
                參考實作：<code className="font-mono">Backend/sdk/provider</code> 會在收到回報時自動保存證據並在期限前自行結算。詳見
                <Link href="/docs/whitepaper" className="link ml-1">
                  協議說明
                </Link>
                。
              </p>
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}
