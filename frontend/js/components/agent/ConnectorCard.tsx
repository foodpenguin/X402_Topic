'use client'
import { t } from '@/libs/i18n'

/**
 * 怎麼把代理服務加到 Claude（connector）。網址是代理服務的 MCP 資源網址（預設是 origin 加 /mcp；
 * 營運方改過 MCP_RESOURCE_URL 時以營運方給的為準）。加入後 Claude 會自己轉到本站的授權頁（/agent/authorize）請你同意。
 */
import { CopyButton } from '@/js/components/ui/primitives'
import { mcpConnectorUrl } from '@/libs/agent-service'

export default function ConnectorCard({ baseUrl }: { baseUrl: string }) {
  const url = mcpConnectorUrl(baseUrl)
  const command = `claude mcp add --transport http settle402 ${url}`
  return (
    <section className="card" aria-labelledby="agent-connector">
      <div className="card-header">
        <h2 id="agent-connector" className="card-title">
          {t("把代理服務加到 Claude")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        <div className="space-y-1.5">
          <p className="label">{t("連接器網址")}</p>
          <div className="flex items-center gap-2 rounded-[10px] bg-surface-muted px-3 py-2">
            <code className="min-w-0 flex-1 break-all font-mono text-sm text-ink">{url}</code>
            <CopyButton value={url} label={t("複製網址")} />
          </div>
        </div>
        <ol className="list-decimal space-y-2 pl-5 text-sm text-text-secondary">
          <li>{t("claude.ai、Claude 桌面版與手機版：到設定的「連接器（Connectors）」，新增自訂連接器，貼上上面的網址。")}</li>
          <li>
            {t("Claude Code：在終端機執行下面的指令。")}
            <div className="mt-1.5 flex items-center gap-2 rounded-[10px] bg-surface-muted px-3 py-2">
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink">{command}</code>
              <CopyButton value={command} label={t("複製指令")} />
            </div>
          </li>
          <li>{t("Claude 會開啟本站的授權頁。確認請求來自你剛才的操作，再按「同意」；不是你操作的就按「拒絕」。")}</li>
        </ol>
        <p className="text-xs text-text-muted">{t("Claude 只拿得到代理服務的授權，沒有你的私鑰，也不能自己簽名。")}</p>
      </div>
    </section>
  )
}
