'use client'
import { t } from '@/libs/i18n'

/**
 * 這一頁不做的事（規劃 §4.4）：產生或匯入代理私鑰、代理出金、轉帳給代理錢包、撤銷代理（協議沒有這個機制）。
 * 對應的做法在代理那台機器的命令列（Backend/examples/agent-mcp/cli.js）。
 */
const COMMANDS: { title: () => string; command: string; note: () => string }[] = [
  {
    title: () => t("建立代理的金鑰"),
    command: 'AGENT_KEYSTORE_PASSWORD=… node Backend/examples/agent-mcp/cli.js init --keystore ./agent-keystore.json --label "my agent"',
    note: () => t("金鑰留在那台機器的加密 keystore 裡；印出的設定檔不含金鑰，可貼到上面的「匯入設定檔」。"),
  },
  {
    title: () => t("啟動代理的 MCP server"),
    command: 'node Backend/examples/agent-mcp/cli.js serve',
    note: () => t("需要 GATEWAY_URL、RPC_URL、VAULT、REGISTRY、AGENT_KEYSTORE、AGENT_POLICY 等環境變數；設定範例見 examples/agent-mcp 的 README。"),
  },
  {
    title: () => t("收回 Vault 裡的資金"),
    command: 'node Backend/examples/agent-mcp/cli.js withdraw --amount <units>',
    note: () => t("代理簽出金申請，Gateway 免費代送；款項只會付到代理自己的地址。"),
  },
  {
    title: () => t("把代理錢包裡的資金轉給你"),
    command: 'node Backend/examples/agent-mcp/cli.js sweep --to <your address> [--usdc <units>] [--eth <wei>]',
    note: () => t("需要代理錢包有 ETH 付 gas；執行前會印出內容並要求輸入 yes。"),
  },
]

export default function CommandLineCard() {
  return (
    <section className="card" aria-labelledby="agent-cli">
      <div className="card-header">
        <h2 id="agent-cli" className="card-title">
          {t("在命令列做的事")}
        </h2>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">
          {t("這一頁不產生或匯入代理的私鑰，也不替代理出金或轉帳，協議也沒有撤銷代理的機制。要停用代理，停掉它的程序，再用下面的命令收回資金。")}
        </p>
        <ul className="space-y-4">
          {COMMANDS.map((item) => (
            <li key={item.command} className="space-y-1">
              <p className="text-sm font-medium text-ink">{item.title()}</p>
              <pre className="overflow-x-auto rounded-[10px] bg-surface-muted px-3 py-2 font-mono text-xs text-ink">{item.command}</pre>
              <p className="text-xs text-text-muted">{item.note()}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
