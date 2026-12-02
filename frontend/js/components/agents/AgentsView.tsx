'use client'
import { t, tn } from '@/libs/i18n'

/**
 * 代理錢包（規劃 §4）：擁有者登記自己的 AI 代理、替代理入金、產生預算政策檔，並查看每個代理的餘額、憑證與活動。
 *
 * 協議層沒有「擁有者 → 代理」的鏈上關係：這一頁的清單只是這個瀏覽器記得的地址（localStorage），不是授權也不是控制。
 * 能讓代理停下來的是停掉它的程序；代理最多能花掉的是它在 Vault 的餘額加上政策允許的自動補充。
 * 這一頁不處理任何私鑰（不產生、不匯入、不顯示）。資料都來自 Gateway 的 API 與目標鏈的公開 RPC。
 */
import Link from 'next/link'
import { useState } from 'react'
import AccountBar from '@/js/components/account/AccountBar'
import AddAgentCard from '@/js/components/agents/AddAgentCard'
import AgentCard from '@/js/components/agents/AgentCard'
import BackupCard from '@/js/components/agents/BackupCard'
import CommandLineCard from '@/js/components/agents/CommandLineCard'
import FundAgentCard from '@/js/components/agents/FundAgentCard'
import PolicyCard from '@/js/components/agents/PolicyCard'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import Notice from '@/js/components/status/Notice'
import SyncStatus from '@/js/components/status/SyncStatus'
import { EmptyState } from '@/js/components/ui/primitives'
import { removeAgent } from '@/libs/agents'
import { useAgentList } from '@/libs/hooks/useAgentList'
import { useConsole } from '@/libs/hooks/useConsole'
import { Bot } from 'lucide-react'

export default function AgentsView() {
  const c = useConsole()
  const list = useAgentList(c.chainScope)
  const [fundTarget, setFundTarget] = useState<string | null>(null)
  const [policyTarget, setPolicyTarget] = useState<string | null>(null)

  const fund = (address: string) => {
    setFundTarget(address)
    // 表單在頁面下方：捲過去
    requestAnimationFrame(() => document.getElementById('fund-agent-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }
  const remove = (address: string) => {
    list.apply((agents) => removeAgent(agents, address))
    if (fundTarget?.toLowerCase() === address.toLowerCase()) setFundTarget(null)
    if (policyTarget?.toLowerCase() === address.toLowerCase()) setPolicyTarget(null)
  }

  return (
    <>
      <PageHeader
        title={t("代理錢包（自架模式）")}
        description={t("登記你自己架設的 AI 代理，替它入金、產生預算政策檔，並查看每個代理的餘額、憑證與活動。")}
      />
      <div className="page space-y-6">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>

        <Notice tone="info" title={t("自架模式與代管模式")}>
          <p>
            {tn(
              "這一頁是自架模式：代理程式由你架設，持有自己的金鑰，花的是它在 Vault 的餘額。要讓 Claude 透過連接器提出付款請求、由你用錢包逐張核准的代管模式，請到{0}。",
              <Link key="hosted" className="underline underline-offset-4" href="/agent">
                {t("Claude 代理")}
              </Link>
            )}
          </p>
        </Notice>

        <Notice tone="info" title={t("清單只存在這個瀏覽器")}>
          <p>{t("協議沒有「擁有者與代理」的鏈上關係：這一頁記住的只是你登記過哪些代理地址，不是授權，也不是控制。要停用代理，停掉它的程序，並用命令列出金。")}</p>
        </Notice>
        {!list.available && (
          <Notice tone="warning" title={t("這個瀏覽器無法儲存清單")}>
            <p>{t("頁面照常顯示，但重新整理或關閉分頁後不會記得你登記的代理。可以先匯出備份。")}</p>
          </Notice>
        )}

        <AccountBar account={c.account} walletNotice={false} />

        <AddAgentCard scope={c.chainScope} agents={list.agents} apply={list.apply} />

        <section aria-labelledby="agent-list" className="space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="agent-list" className="text-xl font-extrabold tracking-tight text-ink">
              {t("我的代理")}
            </h2>
            {list.loaded && <span className="text-xs text-text-muted">{t("共 {0} 個", list.agents.length)}</span>}
          </div>
          {!c.chainScope && (
            <div className="card">
              <EmptyState icon={<Bot size={18} />} title={c.idleMessage} />
            </div>
          )}
          {c.chainScope && list.loaded && list.agents.length === 0 && (
            <div className="card">
              <EmptyState icon={<Bot size={18} />} title={t("還沒有登記代理")}>
                {t("在上方貼上代理的地址，或匯入 `cli.js init` 印出的設定檔。")}
              </EmptyState>
            </div>
          )}
          {list.agents.map((entry) => (
            <AgentCard key={entry.address} entry={entry} c={c} onFund={fund} onRemove={remove} canFund={c.account.mode === 'wallet'} />
          ))}
        </section>

        <FundAgentCard c={c} agents={list.agents} target={fundTarget} onTarget={setFundTarget} />

        <PolicyCard c={c} agents={list.agents} apply={list.apply} selected={policyTarget} onSelect={setPolicyTarget} />

        <BackupCard scope={c.chainScope} agents={list.agents} apply={list.apply} />

        <CommandLineCard />

        <SyncStatus result={c.envResult} />
      </div>
    </>
  )
}
