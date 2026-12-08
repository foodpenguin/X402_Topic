'use client'
import { t } from '@/libs/i18n'

/**
 * 代理服務的 MCP 連接器網址與 Claude Code 指令；加入後 Claude 會轉到授權頁（/agent/authorize）。
 * 另說明連上之後 Claude 能唯讀查詢哪些資料（查詢工具不能修改任何東西，付款仍要擁有者用錢包簽名）。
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
          {t("把連接器加到 Claude")}
        </h2>
      </div>
      <div className="card-body space-y-3">
        <p className="text-sm text-text-secondary">{t("在 Claude 的連接器設定貼上網址，Claude 就能連到代理服務。")}</p>
        <div className="space-y-1.5">
          <p className="label">{t("連接器網址")}</p>
          <div className="flex items-center gap-2 rounded-[10px] bg-surface-muted px-3 py-2">
            <code className="min-w-0 flex-1 break-all font-mono text-sm text-ink">{url}</code>
            <CopyButton value={url} label={t("複製網址")} />
          </div>
        </div>
        <div className="space-y-1.5">
          <p className="label">{t("Claude Code 指令")}</p>
          <div className="flex items-center gap-2 rounded-[10px] bg-surface-muted px-3 py-2">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink">{command}</code>
            <CopyButton value={command} label={t("複製指令")} />
          </div>
        </div>
        <div className="space-y-1.5 border-t-2 border-dashed border-line pt-3">
          <p className="text-sm text-text-secondary">{t("連上之後，Claude 只能查詢下列資料，不能修改：")}</p>
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-text-secondary">
            <li>{t("白名單")}</li>
            <li>{t("支出委託與自主付款限額的狀態")}</li>
            <li>{t("待簽付款的狀態")}</li>
            <li>{t("這個錢包最近 50 筆的請求與憑證歷史（包括透過其他連線發出的）")}</li>
            <li>{t("錢包 USDC 與 Vault 可用餘額")}</li>
          </ul>
        </div>
      </div>
    </section>
  )
}
