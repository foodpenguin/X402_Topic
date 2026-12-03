'use client'
import { t } from '@/libs/i18n'

/**
 * 白名單：常用的付款對象，以地址或網址（擇一）加上選填的暱稱。
 * 付款核准時，對象在白名單內就不用再勾選確認（擋下核准的檢查不受影響），見待簽付款頁。
 * 輸入欄位自動判斷地址或網址（libs/agent-allowlist.ts，與代理服務相同的正規化）。
 */
import { useState, type FormEvent } from 'react'
import { ListChecks } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { EmptyState } from '@/js/components/ui/primitives'
import { ALLOWLIST_LABEL_MAX, parseAllowlistInput, shortenAllowlistValue, type AllowlistEntry, type AllowlistInputError } from '@/libs/agent-allowlist'
import { describeAgentServiceError, type AgentServiceClient } from '@/libs/agent-service'
import { useAgentLoad } from '@/libs/hooks/useAgentService'

function inputProblem(code: AllowlistInputError): string {
  if (code === 'empty') return t("請輸入地址或網址。")
  if (code === 'bad_address') return t("地址格式不對。")
  return t("網址格式不對。")
}

export default function AllowlistCard({ client, ownerKey }: { client: AgentServiceClient; ownerKey: string }) {
  const list = useAgentLoad<AllowlistEntry[]>(() => client.listAllowlist(), `allowlist:${ownerKey}`)
  const [value, setValue] = useState('')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState<'add' | string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const parsed = parseAllowlistInput(value)
    if ('error' in parsed) {
      setError(inputProblem(parsed.error))
      return
    }
    setBusy('add')
    setError(null)
    try {
      await client.addAllowlistEntry({ kind: parsed.kind, value: parsed.value, label: label.trim() })
      setValue('')
      setLabel('')
      list.reload()
    } catch (e) {
      setError(describeAgentServiceError(e))
    } finally {
      setBusy(null)
    }
  }

  const remove = async (entry: AllowlistEntry) => {
    if (busy) return
    setBusy(entry.id)
    setError(null)
    try {
      await client.removeAllowlistEntry(entry.id)
    } catch (e) {
      setError(describeAgentServiceError(e))
    } finally {
      setBusy(null)
      // 找不到（已在別處刪除）也一樣重新載入，畫面以伺服器上的為準
      list.reload()
    }
  }

  return (
    <section className="card" aria-labelledby="agent-allowlist">
      <div className="card-header">
        <h2 id="agent-allowlist" className="card-title">
          {t("白名單")}
        </h2>
        <button type="button" className="btn-ghost btn-sm" onClick={list.reload} disabled={list.status === 'loading'}>
          {t("重新整理")}
        </button>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">{t("白名單內的對象，核准時不用再勾選確認。")}</p>

        <form className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-end" onSubmit={(event) => void add(event)}>
          <div>
            <label htmlFor="allowlist-value" className="label mb-1 block">
              {t("地址或網址")}
            </label>
            <input
              id="allowlist-value"
              type="text"
              className="input font-mono"
              placeholder={t("0x… 或 api.example.com")}
              autoComplete="off"
              spellCheck={false}
              value={value}
              disabled={busy !== null}
              onChange={(event) => setValue(event.target.value)}
            />
          </div>
          <div>
            <label htmlFor="allowlist-label" className="label mb-1 block">
              {t("暱稱（選填）")}
            </label>
            <input
              id="allowlist-label"
              type="text"
              className="input"
              maxLength={ALLOWLIST_LABEL_MAX}
              autoComplete="off"
              value={label}
              disabled={busy !== null}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
          <button type="submit" className="btn-primary btn-sm" disabled={busy !== null} aria-busy={busy === 'add' ? 'true' : undefined}>
            {busy === 'add' ? t("處理中…") : t("新增")}
          </button>
        </form>

        {error && (
          <Notice tone="error">
            <p>{error}</p>
          </Notice>
        )}
        {list.status === 'error' && (
          <Notice tone="error" title={t("無法載入白名單")} action={<button type="button" className="btn-secondary btn-sm" onClick={list.reload}>{t("重試")}</button>}>
            <p>{list.error}</p>
          </Notice>
        )}
        {(list.status === 'idle' || list.status === 'loading') && !list.data && (
          <div className="skeleton h-20 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}
        {list.status === 'ready' && list.data.length === 0 && <EmptyState icon={<ListChecks size={18} />} title={t("還沒有白名單項目")} />}
        {list.data && list.data.length > 0 && (
          <ul className="divide-y divide-line">
            {list.data.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  {entry.label !== '' && <p className="break-words font-medium text-ink">{entry.label}</p>}
                  <p className={`break-all font-mono text-xs ${entry.label !== '' ? 'text-text-muted' : 'text-ink'}`} title={entry.value}>
                    {shortenAllowlistValue(entry)}
                  </p>
                </div>
                <button type="button" className="btn-secondary btn-sm" onClick={() => void remove(entry)} disabled={busy !== null} aria-busy={busy === entry.id ? 'true' : undefined}>
                  {t("刪除")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
