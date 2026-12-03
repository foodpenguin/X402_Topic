'use client'
import { t } from '@/libs/i18n'

/**
 * 已連線的客戶端（規劃 6.2「客戶端的顯示」）：代理服務的 DCR 每次重新連線都會註冊新的客戶端，
 * 客戶端自報的名稱不可信（任何人都可以取名為「Claude」），所以主要依「redirect 的主機」與「建立時間」辨識；
 * 名稱只當附註，並明確標示不可信。撤銷會停用這個擁有者在該客戶端的全部權杖，需要確認。
 * 「自主付款」開關（預設關閉）：只有開著的客戶端，才能在支出委託的額度內不經逐筆核准付款；撤銷客戶端會一併清掉這個開關。
 */
import { useState } from 'react'
import { Plug } from 'lucide-react'
import ConfirmDialog from '@/js/components/ui/ConfirmDialog'
import Notice from '@/js/components/status/Notice'
import { EmptyState, StatusBadge } from '@/js/components/ui/primitives'
import {
  clientKind,
  describeAgentServiceError,
  type AgentClientInfo,
  type AgentServiceClient,
  type ClientStatus,
} from '@/libs/agent-service'
import type { Tone } from '@/libs/credentials'
import { formatDateTime } from '@/libs/format'
import { useAgentLoad } from '@/libs/hooks/useAgentService'

const STATUS: Record<ClientStatus, { tone: Tone; label: () => string }> = {
  active: { tone: 'success', label: () => t("使用中") },
  expired: { tone: 'neutral', label: () => t("已到期") },
  revoked: { tone: 'neutral', label: () => t("已撤銷") },
}

function kindLabel(host: string): string {
  const kind = clientKind(host)
  if (kind === 'claude-web') return t("Claude（claude.ai、桌面版或手機）")
  if (kind === 'loopback') return t("本機的 Claude Code（localhost）")
  return t("其他客戶端")
}

const when = (ms: number | null): string => (ms === null ? '—' : formatDateTime(new Date(ms)) ?? '—')

export default function ClientsCard({ client, ownerKey }: { client: AgentServiceClient; ownerKey: string }) {
  const clients = useAgentLoad<AgentClientInfo[]>(() => client.listClients(), `clients:${ownerKey}`)
  const [target, setTarget] = useState<AgentClientInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 切換自主付款：進行中的客戶端編號與失敗說明
  const [toggling, setToggling] = useState<string | null>(null)
  const [toggleError, setToggleError] = useState<string | null>(null)

  const setAutonomous = async (c: AgentClientInfo, enabled: boolean) => {
    if (toggling) return
    setToggling(c.id)
    setToggleError(null)
    try {
      await client.setClientAutonomous(c.id, enabled)
    } catch (e) {
      setToggleError(describeAgentServiceError(e))
    } finally {
      setToggling(null)
      // 成功或失敗都以伺服器上的為準
      clients.reload()
    }
  }

  const revoke = async () => {
    if (!target || busy) return
    setBusy(true)
    setError(null)
    try {
      await client.revokeClient(target.id)
      setTarget(null)
      clients.reload()
    } catch (e) {
      setError(describeAgentServiceError(e))
      // 找不到（已被撤銷或清掉）：清單重新載入後就會反映實際狀態
      clients.reload()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card" aria-labelledby="agent-clients">
      <div className="card-header">
        <h2 id="agent-clients" className="card-title">
          {t("已連線的客戶端")}
        </h2>
        <button type="button" className="btn-ghost btn-sm" onClick={clients.reload} disabled={clients.status === 'loading'}>
          {t("重新整理")}
        </button>
      </div>
      <div className="card-body space-y-4">
        {clients.status === 'error' && (
          <Notice tone="error" title={t("無法載入客戶端清單")} action={<button type="button" className="btn-secondary btn-sm" onClick={clients.reload}>{t("重試")}</button>}>
            <p>{clients.error}</p>
          </Notice>
        )}
        {(clients.status === 'idle' || clients.status === 'loading') && !clients.data && (
          <div className="skeleton h-20 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}
        {clients.status === 'ready' && clients.data.length === 0 && (
          <EmptyState icon={<Plug size={18} />} title={t("還沒有連線的客戶端")} />
        )}
        {toggleError && (
          <Notice tone="error">
            <p>{toggleError}</p>
          </Notice>
        )}
        {clients.data && clients.data.length > 0 && (
          <ul className="divide-y divide-line">
            {clients.data.map((c) => (
              <li key={c.id} className={`flex flex-wrap items-start justify-between gap-3 py-3 ${c.status === 'revoked' ? 'opacity-70' : ''}`}>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{kindLabel(c.redirectHost)}</span>
                    <StatusBadge tone={STATUS[c.status].tone}>{STATUS[c.status].label()}</StatusBadge>
                  </div>
                  <p className="text-xs text-text-secondary">
                    {t("轉址主機 {0} · 建立於 {1}", c.redirectHost, when(c.createdAtMs))}
                  </p>
                  <p className="text-xs text-text-muted">
                    {t("最後授權 {0} · 最後使用 {1} · 有效授權 {2} 組", when(c.lastAuthorizedAtMs), when(c.lastUsedAtMs), c.activeAuthorizations)}
                  </p>
                  {c.name && (
                    <p className="break-words text-xs text-text-muted">
                      {t("自報名稱（不可信）：")}
                      <span className="text-text-secondary">{c.name}</span>
                    </p>
                  )}
                </div>
                {c.status !== 'revoked' && (
                  <div className="flex flex-wrap items-center gap-3">
                    {c.status === 'active' && (
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={c.autonomous}
                          disabled={toggling !== null}
                          onChange={(event) => void setAutonomous(c, event.target.checked)}
                          aria-busy={toggling === c.id ? 'true' : undefined}
                        />
                        {t("自主付款")}
                      </label>
                    )}
                    <button type="button" className="btn-secondary btn-sm" onClick={() => { setError(null); setTarget(c) }}>
                      {t("撤銷")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <ConfirmDialog
        open={target !== null}
        title={t("撤銷這個客戶端？")}
        confirmLabel={t("撤銷")}
        busy={busy}
        error={error}
        onConfirm={() => void revoke()}
        onCancel={() => setTarget(null)}
      >
        {target && (
          <>
            <p>{t("{0}，建立於 {1}。", kindLabel(target.redirectHost), when(target.createdAtMs))}</p>
            <p>{t("撤銷後權杖立即失效，這個連線核准的憑證也不能再付款。")}</p>
            <p>{t("已圈存的資金照原規則到期釋放或結算。")}</p>
          </>
        )}
      </ConfirmDialog>
    </section>
  )
}
