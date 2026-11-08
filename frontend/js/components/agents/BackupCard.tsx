'use client'
import { t } from '@/libs/i18n'

/**
 * 代理清單的備份（規劃 §4.2）：匯出整份清單成 JSON；匯入時鏈與 Vault 必須與目前的部署相同，
 * 已經在清單裡的地址保留現有的。清單只存在這個瀏覽器，換瀏覽器或清除網站資料前請先備份。
 */
import { useState, type ChangeEvent } from 'react'
import { FileUp, Save } from 'lucide-react'
import { readTextFile, saveTextFile } from '@/js/components/agents/download'
import Notice from '@/js/components/status/Notice'
import { agentImportMessage, exportAgents, mergeAgents, parseAgentBackup, type AgentEntry } from '@/libs/agents'
import type { DeploymentScope } from '@/libs/query-keys'

export default function BackupCard({
  scope,
  agents,
  apply,
}: {
  scope: DeploymentScope | null
  agents: AgentEntry[]
  apply: (change: (list: AgentEntry[]) => AgentEntry[]) => AgentEntry[]
}) {
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const exportList = () => {
    if (!scope) return
    saveTextFile(`settle402-agents-${scope.chainId}.json`, exportAgents(agents, scope))
  }

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !scope) return
    setDone(null)
    setError(null)
    let text: string
    try {
      text = await readTextFile(file)
    } catch {
      return setError(t("無法讀取這個檔案（太大或不是文字檔）。"))
    }
    const parsed = parseAgentBackup(text, scope)
    if (!parsed.ok) return setError(agentImportMessage(parsed.reason, parsed.detail))
    let summary = { added: 0, duplicates: 0, overflow: 0 }
    apply((list) => {
      const merged = mergeAgents(list, parsed.agents)
      summary = merged
      return merged.list
    })
    const parts = [t("加入 {0} 個代理", summary.added)]
    if (summary.duplicates > 0) parts.push(t("{0} 個已在清單裡而略過", summary.duplicates))
    if (summary.overflow > 0) parts.push(t("{0} 個因清單已滿而略過", summary.overflow))
    if (parsed.skipped > 0) parts.push(t("{0} 個內容不正確而略過", parsed.skipped))
    setDone(parts.join(t("；")) + t("。"))
  }

  return (
    <section className="card" aria-labelledby="agent-backup">
      <div className="card-header">
        <h2 id="agent-backup" className="card-title">
          {t("備份與還原清單")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">{t("清單只存在這個瀏覽器。換瀏覽器或清除網站資料前先匯出；備份檔只有地址、名稱與你附上的政策，沒有任何金鑰。")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary" onClick={exportList} disabled={!scope || agents.length === 0}>
            <Save size={16} aria-hidden />
            {t("匯出清單")}
          </button>
          <label className={`btn-secondary cursor-pointer ${scope ? '' : 'pointer-events-none opacity-60'}`}>
            <FileUp size={16} aria-hidden />
            {t("匯入備份")}
            <input type="file" accept=".json,application/json" className="sr-only" onChange={onFile} disabled={!scope} />
          </label>
        </div>
        {error && (
          <Notice tone="error" title={t("沒有匯入")}>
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
