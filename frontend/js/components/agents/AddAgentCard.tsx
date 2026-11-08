'use client'
import { t } from '@/libs/i18n'

/**
 * 登記代理（規劃 §4.2）：貼上地址與名稱，或匯入 `cli.js init`／`profile` 印出的代理設定檔。
 * 設定檔的 chainId 與 vault 必須等於目前的部署，否則拒絕並說明原因。清單只存在這個瀏覽器；
 * 這裡不產生、不匯入、不顯示任何私鑰。
 */
import { useState, type ChangeEvent, type FormEvent } from 'react'
import { FileUp, Plus } from 'lucide-react'
import { readTextFile } from '@/js/components/agents/download'
import Notice from '@/js/components/status/Notice'
import { addAgent, agentImportMessage, parseAgentAddress, parseAgentProfile, sanitizeLabel, MAX_LABEL, type AgentEntry } from '@/libs/agents'
import type { DeploymentScope } from '@/libs/query-keys'

type Mode = 'address' | 'profile'

export default function AddAgentCard({
  scope,
  agents,
  apply,
}: {
  scope: DeploymentScope | null
  agents: AgentEntry[]
  apply: (change: (list: AgentEntry[]) => AgentEntry[]) => AgentEntry[]
}) {
  const [mode, setMode] = useState<Mode>('address')
  const [label, setLabel] = useState('')
  const [address, setAddress] = useState('')
  const [profile, setProfile] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const finish = (entry: Omit<AgentEntry, 'addedAt'>) => {
    const result = addAgent(agents, { ...entry, addedAt: Date.now() })
    if (!result.ok) {
      setError(agentImportMessage(result.reason, result.detail))
      return false
    }
    apply((list) => {
      const again = addAgent(list, { ...entry, addedAt: Date.now() })
      return again.ok ? again.list : list
    })
    setDone(t("已加入「{0}」。", entry.label))
    setError(null)
    return true
  }

  const submitAddress = (event: FormEvent) => {
    event.preventDefault()
    setDone(null)
    const parsed = parseAgentAddress(address)
    if (!parsed.ok) return setError(agentImportMessage(parsed.reason, parsed.detail))
    if (finish({ address: parsed.address, label: sanitizeLabel(label) || t("代理") })) {
      setAddress('')
      setLabel('')
    }
  }

  const submitProfile = (event: FormEvent) => {
    event.preventDefault()
    setDone(null)
    if (!scope) return setError(t("尚未取得部署資訊，無法核對設定檔屬於哪個部署。"))
    const parsed = parseAgentProfile(profile, scope)
    if (!parsed.ok) return setError(agentImportMessage(parsed.reason, parsed.detail))
    // 設定檔裡的名稱可以被這裡輸入的名稱取代
    const custom = sanitizeLabel(label)
    if (finish({ ...parsed.entry, label: custom || parsed.entry.label })) {
      setProfile('')
      setLabel('')
    }
  }

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setDone(null)
    try {
      setProfile(await readTextFile(file))
      setError(null)
    } catch {
      setError(t("無法讀取這個檔案（太大或不是文字檔）。"))
    }
  }

  return (
    <section className="card" aria-labelledby="add-agent">
      <div className="card-header">
        <h2 id="add-agent" className="card-title">
          {t("登記代理")}
        </h2>
        <div className="segmented" role="group" aria-label={t("登記方式")}>
          <button type="button" aria-pressed={mode === 'address'} onClick={() => setMode('address')}>
            {t("貼上地址")}
          </button>
          <button type="button" aria-pressed={mode === 'profile'} onClick={() => setMode('profile')}>
            {t("匯入設定檔")}
          </button>
        </div>
      </div>
      <div className="card-body space-y-4">
        {!scope && <Notice tone="info">{t("等待 Gateway 的網路與部署資訊後才能登記代理。")}</Notice>}
        <div className="space-y-1.5">
          <label htmlFor="agent-label" className="label">
            {t("名稱")}
          </label>
          <input
            id="agent-label"
            className="input"
            value={label}
            maxLength={MAX_LABEL}
            placeholder={t("例如：研究用代理")}
            onChange={(event) => setLabel(event.target.value)}
          />
          <p className="text-xs text-text-muted">{t("最多 {0} 個字；只用來在這個瀏覽器辨認代理。", MAX_LABEL)}</p>
        </div>

        {mode === 'address' ? (
          <form className="space-y-4" onSubmit={submitAddress}>
            <div className="space-y-1.5">
              <label htmlFor="agent-address" className="label">
                {t("代理地址")}
              </label>
              <input
                id="agent-address"
                className="input font-mono"
                value={address}
                spellCheck={false}
                autoComplete="off"
                placeholder="0x…"
                onChange={(event) => setAddress(event.target.value)}
              />
              <p className="text-xs text-text-muted">{t("代理的 EOA 地址（`cli.js init` 會印出）。大小寫混用時 checksum 必須正確。")}</p>
            </div>
            <button type="submit" className="btn-primary" disabled={!scope || address.trim() === ''}>
              <Plus size={16} aria-hidden />
              {t("加入清單")}
            </button>
          </form>
        ) : (
          <form className="space-y-4" onSubmit={submitProfile}>
            <div className="space-y-1.5">
              <label htmlFor="agent-profile" className="label">
                {t("代理設定檔（JSON）")}
              </label>
              <textarea
                id="agent-profile"
                className="input min-h-[7rem] font-mono"
                value={profile}
                spellCheck={false}
                placeholder={'{ "version": 1, "address": "0x…", "chainId": 84532, "vault": "0x…", "label": "…" }'}
                onChange={(event) => setProfile(event.target.value)}
              />
              <p className="text-xs text-text-muted">{t("貼上 `cli.js init` 或 `cli.js profile` 印出的內容，或選擇檔案。設定檔不含任何金鑰；chainId 與 vault 必須是目前的部署。")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" className="btn-primary" disabled={!scope || profile.trim() === ''}>
                <Plus size={16} aria-hidden />
                {t("匯入並加入清單")}
              </button>
              <label className="btn-secondary cursor-pointer">
                <FileUp size={16} aria-hidden />
                {t("選擇檔案")}
                <input type="file" accept=".json,application/json" className="sr-only" onChange={onFile} />
              </label>
            </div>
          </form>
        )}

        {error && (
          <Notice tone="error" title={t("沒有加入")}>
            <p>{error}</p>
          </Notice>
        )}
        {done && (
          <Notice tone="info">
            <p>{done}</p>
          </Notice>
        )}
      </div>
    </section>
  )
}
