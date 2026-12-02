'use client'
import { t } from '@/libs/i18n'

/**
 * 瀏覽器本機的清單（規劃決定 6、第 2.2 節第 3 點、第 7 節第 4 點）：常用供應商，以及 exact 的「主機 → 收款地址」表。
 * 付款核准頁用它們核對收款方：不在清單內就強警示。清單只存在這個瀏覽器（localStorage），不傳給任何伺服器；
 * 瀏覽器可能清掉網站資料，所以提供匯出與匯入。匯入嚴格驗證，有衝突時由你選擇保留或取代。
 * localStorage 不能用時頁面照常可用，只是不記得。
 */
import { useState, type ChangeEvent, type FormEvent } from 'react'
import { FileUp, Plus, Save } from 'lucide-react'
import { readTextFile, saveTextFile } from '@/js/components/agents/download'
import Notice from '@/js/components/status/Notice'
import { AddressText } from '@/js/components/ui/primitives'
import { MAX_LABEL } from '@/libs/agents'
import {
  addPayee,
  addProvider,
  applyMerge,
  exportLists,
  listEditMessage,
  listImportMessage,
  parseListsBackup,
  planMerge,
  removePayee,
  removeProvider,
  type AgentLocalLists,
  type MergeChoice,
} from '@/libs/agent-local-lists'
import { useAgentLocalLists } from '@/libs/hooks/useAgentLocalLists'

function RemoveButton({ label, onRemove }: { label: string; onRemove: () => void }) {
  const [confirm, setConfirm] = useState(false)
  if (!confirm) {
    return (
      <button type="button" className="btn-ghost btn-sm" onClick={() => setConfirm(true)} aria-label={t("從清單移除 {0}", label)}>
        {t("移除")}
      </button>
    )
  }
  return (
    <span className="flex items-center gap-1.5 text-xs text-text-secondary" role="group" aria-label={t("確認移除")}>
      {t("只從這個瀏覽器移除")}
      <button type="button" className="btn-secondary btn-sm" onClick={onRemove}>
        {t("移除")}
      </button>
      <button type="button" className="btn-ghost btn-sm" onClick={() => setConfirm(false)}>
        {t("取消")}
      </button>
    </span>
  )
}

export default function LocalListsCard({ chainId }: { chainId: number | null }) {
  const store = useAgentLocalLists(chainId)
  const { lists } = store

  const [pAddress, setPAddress] = useState('')
  const [pLabel, setPLabel] = useState('')
  const [pError, setPError] = useState<string | null>(null)
  const [hHost, setHHost] = useState('')
  const [hAddress, setHAddress] = useState('')
  const [hLabel, setHLabel] = useState('')
  const [hError, setHError] = useState<string | null>(null)

  const [importError, setImportError] = useState<string | null>(null)
  const [importDone, setImportDone] = useState<string | null>(null)
  /** 等待使用者確認的匯入：檔案內容與每個衝突的選擇（預設保留現有的）。合併計畫每次都用目前的清單重算。 */
  const [pending, setPending] = useState<{ incoming: AgentLocalLists; choices: Record<string, MergeChoice> } | null>(null)

  if (chainId === null) {
    return (
      <section className="card" aria-labelledby="agent-lists">
        <div className="card-body">
          <Notice tone="warning" title={t("無法使用本機清單")}>
            <p>{t("NEXT_PUBLIC_CHAIN_ID 設定無效，不知道清單要屬於哪一條鏈。")}</p>
          </Notice>
        </div>
      </section>
    )
  }

  const submitProvider = (event: FormEvent) => {
    event.preventDefault()
    const result = addProvider(lists, { address: pAddress, label: pLabel }, Date.now())
    if (!result.ok) return setPError(listEditMessage(result.reason))
    store.apply((current) => {
      const again = addProvider(current, { address: pAddress, label: pLabel }, Date.now())
      return again.ok ? again.lists : current
    })
    setPError(null)
    setPAddress('')
    setPLabel('')
  }

  const submitPayee = (event: FormEvent) => {
    event.preventDefault()
    const result = addPayee(lists, { host: hHost, address: hAddress, label: hLabel }, Date.now())
    if (!result.ok) return setHError(listEditMessage(result.reason))
    store.apply((current) => {
      const again = addPayee(current, { host: hHost, address: hAddress, label: hLabel }, Date.now())
      return again.ok ? again.lists : current
    })
    setHError(null)
    setHHost('')
    setHAddress('')
    setHLabel('')
  }

  const exportFile = () => saveTextFile(`settle402-agent-lists-${chainId}.json`, exportLists(lists, chainId, new Date()))

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setImportDone(null)
    setImportError(null)
    setPending(null)
    let text: string
    try {
      text = await readTextFile(file)
    } catch {
      return setImportError(t("無法讀取這個檔案（太大或不是文字檔）。"))
    }
    const parsed = parseListsBackup(text, chainId)
    if (!parsed.ok) return setImportError(listImportMessage(parsed.reason, parsed.detail))
    const choices: Record<string, MergeChoice> = {}
    for (const c of planMerge(lists, parsed.lists).conflicts) choices[c.key] = 'keep'
    setPending({ incoming: parsed.lists, choices })
  }

  const plan = pending ? planMerge(lists, pending.incoming) : null

  const confirmImport = () => {
    if (!pending) return
    let summary = { added: 0, replaced: 0, kept: 0, overflow: 0 }
    let same = 0
    store.apply((current) => {
      // 以套用當下的清單重算：另一個分頁同時改過清單時不會蓋掉對方的變更
      const fresh = planMerge(current, pending.incoming)
      same = fresh.same
      const result = applyMerge(current, fresh, pending.choices)
      summary = result
      return result.lists
    })
    const parts = [t("加入 {0} 筆", summary.added)]
    if (summary.replaced > 0) parts.push(t("取代 {0} 筆", summary.replaced))
    if (summary.kept > 0) parts.push(t("{0} 筆衝突保留現有的", summary.kept))
    if (same > 0) parts.push(t("{0} 筆已相同而略過", same))
    if (summary.overflow > 0) parts.push(t("{0} 筆因清單已滿而略過", summary.overflow))
    setImportDone(parts.join(t("；")) + t("。"))
    setPending(null)
  }

  const total = lists.providers.length + lists.payees.length

  return (
    <section className="card" aria-labelledby="agent-lists">
      <div className="card-header">
        <h2 id="agent-lists" className="card-title">
          {t("本機清單：常用供應商與收款地址")}
        </h2>
      </div>
      <div className="card-body space-y-6">
        <p className="text-sm text-text-secondary">
          {t("付款核准時，用這兩份清單核對收款方：不在清單內的供應商、或與表中不同的收款地址，都會被強警示。清單只存在這個瀏覽器，不會傳給代理服務或 Gateway。")}
        </p>
        {!store.available && (
          <Notice tone="warning" title={t("這個瀏覽器無法儲存清單")}>
            <p>{t("頁面照常可用，但重新整理或關閉分頁後不會記得。可以先匯出備份。")}</p>
          </Notice>
        )}

        {/* 常用供應商 */}
        <div className="space-y-3">
          <h3 className="text-base font-bold text-ink">{t("常用供應商")}</h3>
          <form className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-end" onSubmit={submitProvider}>
            <div className="space-y-1.5">
              <label htmlFor="fav-address" className="label">
                {t("供應商地址")}
              </label>
              <input id="fav-address" className="input font-mono" value={pAddress} onChange={(e) => setPAddress(e.target.value)} placeholder="0x…" autoComplete="off" spellCheck={false} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="fav-label" className="label">
                {t("備註")}
              </label>
              <input id="fav-label" className="input" value={pLabel} maxLength={MAX_LABEL} onChange={(e) => setPLabel(e.target.value)} placeholder={t("例如：天氣 API")} />
            </div>
            <button type="submit" className="btn-secondary" disabled={pAddress.trim() === ''}>
              <Plus size={16} aria-hidden />
              {t("加入")}
            </button>
          </form>
          {pError && (
            <p role="alert" className="text-sm text-red-800">
              {pError}
            </p>
          )}
          {lists.providers.length === 0 ? (
            <p className="text-sm text-text-muted">{store.loaded ? t("還沒有常用供應商。") : t("載入中")}</p>
          ) : (
            <ul className="divide-y divide-line">
              {lists.providers.map((p) => (
                <li key={p.address} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 space-y-0.5">
                    <AddressText address={p.address} full />
                    {p.label && <p className="break-words text-xs text-text-secondary">{p.label}</p>}
                  </div>
                  <RemoveButton label={p.label || p.address} onRemove={() => store.apply((current) => removeProvider(current, p.address))} />
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* exact 的主機 → 收款地址 */}
        <div className="space-y-3">
          <h3 className="text-base font-bold text-ink">{t("exact 的收款地址表（主機 → 收款地址）")}</h3>
          <p className="text-xs text-text-muted">
            {t("exact 的收款地址是代理服務轉述的，瀏覽器讀不到第三方的 402 回應，沒辦法獨立驗證；所以只能用這張表核對。同一個主機只能有一個收款地址。")}
          </p>
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={submitPayee}>
            <div className="space-y-1.5">
              <label htmlFor="payee-host" className="label">
                {t("主機或網址")}
              </label>
              <input id="payee-host" className="input" value={hHost} onChange={(e) => setHHost(e.target.value)} placeholder="api.example.com" autoComplete="off" spellCheck={false} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="payee-address" className="label">
                {t("收款地址")}
              </label>
              <input id="payee-address" className="input font-mono" value={hAddress} onChange={(e) => setHAddress(e.target.value)} placeholder="0x…" autoComplete="off" spellCheck={false} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="payee-label" className="label">
                {t("備註")}
              </label>
              <input id="payee-label" className="input" value={hLabel} maxLength={MAX_LABEL} onChange={(e) => setHLabel(e.target.value)} />
            </div>
            <div className="flex items-end">
              <button type="submit" className="btn-secondary" disabled={hHost.trim() === '' || hAddress.trim() === ''}>
                <Plus size={16} aria-hidden />
                {t("加入")}
              </button>
            </div>
          </form>
          {hError && (
            <p role="alert" className="text-sm text-red-800">
              {hError}
            </p>
          )}
          {lists.payees.length === 0 ? (
            <p className="text-sm text-text-muted">{store.loaded ? t("還沒有收款地址。") : t("載入中")}</p>
          ) : (
            <ul className="divide-y divide-line">
              {lists.payees.map((p) => (
                <li key={p.host} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 space-y-0.5">
                    <p className="break-all font-mono text-sm text-ink">{p.host}</p>
                    <AddressText address={p.address} full />
                    {p.label && <p className="break-words text-xs text-text-secondary">{p.label}</p>}
                  </div>
                  <RemoveButton label={p.host} onRemove={() => store.apply((current) => removePayee(current, p.host))} />
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* 備份 */}
        <div className="space-y-3">
          <h3 className="text-base font-bold text-ink">{t("備份與還原")}</h3>
          <p className="text-xs text-text-muted">
            {t("清單只存在這個瀏覽器。換瀏覽器或清除網站資料前先匯出。備份檔只有地址、主機與備註，沒有任何金鑰；匯入時任何一筆格式不對就整份不匯入。")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn-secondary" onClick={exportFile} disabled={total === 0}>
              <Save size={16} aria-hidden />
              {t("匯出清單")}
            </button>
            <label className="btn-secondary cursor-pointer">
              <FileUp size={16} aria-hidden />
              {t("匯入備份")}
              <input type="file" accept=".json,application/json" className="sr-only" onChange={onFile} />
            </label>
          </div>
          {importError && (
            <Notice tone="error" title={t("沒有匯入")}>
              <p>{importError}</p>
            </Notice>
          )}
          {importDone && (
            <Notice tone="info">
              <p>{importDone}</p>
            </Notice>
          )}
          {pending && plan && (
            <div className="space-y-3 rounded-[12px] bg-surface-subtle p-4 text-sm">
              <p className="font-medium text-ink">
                {t(
                  "檔案裡有 {0} 筆：新增 {1} 筆、已相同 {2} 筆、衝突 {3} 筆。",
                  pending.incoming.providers.length + pending.incoming.payees.length,
                  plan.addProviders.length + plan.addPayees.length,
                  plan.same,
                  plan.conflicts.length
                )}
              </p>
              {plan.conflicts.length > 0 && (
                <ul className="space-y-3">
                  {plan.conflicts.map((c) => (
                    <li key={c.key} className="space-y-1.5">
                      <p className="break-all text-xs font-medium text-ink">
                        {c.kind === 'provider' ? t("供應商 {0}：備註不同", c.current.address) : t("主機 {0}：收款地址或備註不同", c.current.host)}
                      </p>
                      <fieldset className="space-y-1">
                        <legend className="sr-only">{c.key}</legend>
                        <label className="flex items-start gap-2">
                          <input
                            type="radio"
                            name={c.key}
                            checked={pending.choices[c.key] !== 'replace'}
                            onChange={() => setPending({ ...pending, choices: { ...pending.choices, [c.key]: 'keep' } })}
                          />
                          <span className="min-w-0 break-all">
                            {t("保留現有的")}
                            {c.kind === 'provider' ? `: ${c.current.label || '—'}` : `: ${c.current.address}${c.current.label ? ` (${c.current.label})` : ''}`}
                          </span>
                        </label>
                        <label className="flex items-start gap-2">
                          <input
                            type="radio"
                            name={c.key}
                            checked={pending.choices[c.key] === 'replace'}
                            onChange={() => setPending({ ...pending, choices: { ...pending.choices, [c.key]: 'replace' } })}
                          />
                          <span className="min-w-0 break-all">
                            {t("換成檔案裡的")}
                            {c.kind === 'provider' ? `: ${c.incoming.label || '—'}` : `: ${c.incoming.address}${c.incoming.label ? ` (${c.incoming.label})` : ''}`}
                          </span>
                        </label>
                      </fieldset>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn-primary btn-sm" onClick={confirmImport}>
                  {t("匯入")}
                </button>
                <button type="button" className="btn-ghost btn-sm" onClick={() => setPending(null)}>
                  {t("取消")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
