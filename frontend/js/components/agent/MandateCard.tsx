'use client'
import { t } from '@/libs/i18n'

/**
 * 支出委託卡片：建立 → 登記 → 政策、額度與狀態、緊急停用、撤銷。
 * 只有外部錢包可以簽（Email 錢包只顯示一行原因）；要簽的內容一律由主控台自己組出並核對，不採用代理服務提供的 typed data。
 * 「請求已送出」「交易已確認」「Gateway 已同步」是三個獨立的步驟，見流程進度。
 * 從供應商頁按「加入支出委託」會帶著 ?addProvider=0x… 來：網址參數讀到就移除，等 Gateway 的委託資料讀到之後才判斷
 * （有沒有政策要看 Gateway）：只有一份可設定政策的委託時直接打開它的政策表單並預先加入、捲到畫面上；
 * 有多份時請使用者選一份；沒有時說明要先建立委託。Gateway 讀不到時顯示原因，讀到後自動繼續。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ShieldCheck } from 'lucide-react'
import MandateForm from '@/js/components/agent/MandateForm'
import MandateItem from '@/js/components/agent/MandateItem'
import type { DirectoryState, PaidProviders } from '@/js/components/agent/MandatePolicyForm'
import Notice from '@/js/components/status/Notice'
import FlowSteps from '@/js/components/tx/FlowSteps'
import ConfirmDialog from '@/js/components/ui/ConfirmDialog'
import { EmptyState } from '@/js/components/ui/primitives'
import { describeApiError } from '@/libs/api/errors'
import { explorerUrl } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import type { ProviderSummary } from '@/libs/api/types'
import { isAddressLike, shortAddress } from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'
import { useProviders, useUserMacaroons } from '@/libs/hooks/useGatewayQueries'
import { useMandateConsole, type MandateAction, type MandateConsole } from '@/libs/hooks/useMandates'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'
import { paidProviders } from '@/libs/mandate-providers'
import type { MandateRow } from '@/libs/mandate-view'
import type { DeploymentScope } from '@/libs/query-keys'

function actionLabel(action: MandateAction): string {
  switch (action) {
    case 'create':
      return t("建立委託")
    case 'policy':
      return t("設定政策")
    case 'stop':
      return t("緊急停用")
    case 'revoke':
      return t("撤銷")
    case 'retire':
      return t("銷毀金鑰")
  }
}

const NO_PROVIDERS: readonly ProviderSummary[] = []

/** 付過款的供應商：取錢包最近這麼多張憑證的收款方 */
const PAID_LOOKBACK = 100

const toState = (s: string): DirectoryState => (s === 'ready' ? 'ready' : s === 'error' ? 'error' : s === 'loading' ? 'loading' : 'idle')

/** 委託項目的元素 id（捲到畫面上用） */
const mandateDomId = (mandateHash: string) => `mandate-${mandateHash.toLowerCase()}`

/** 可以設定政策的委託：有效或暫停且已有政策（改政策），或剛登記、下一步就是設定政策 */
function canSetPolicy(row: MandateRow): boolean {
  return ((row.status === 'active' || row.status === 'paused') && !!row.gateway?.policy) || row.nextStep === 'policy'
}

/** 接上資料與動作的卡片（登入代理服務之後才會繪製）。供應商目錄（Gateway 第一頁）用來顯示與選取政策的供應商 */
export default function MandateCard({ svc }: { svc: AgentServiceState }) {
  const env = useEnvironment().environment
  const scope = env.status === 'ready' ? env.scope : null
  const providers = useProviders(scope, '')
  const view = providers.view
  const directory = view.state === 'ready' ? view.data.data : NO_PROVIDERS
  const directoryState = toState(view.state)
  const owner = svc.session?.address ?? null
  const tickets = useUserMacaroons(scope, owner, 1, PAID_LOOKBACK, '').view
  const paidList = tickets.state === 'ready' ? tickets.data.data : null
  const paid = useMemo<PaidProviders>(() => ({ addresses: paidList ? paidProviders(paidList) : [], state: toState(tickets.state) }), [paidList, tickets.state])
  return <MandateCardView m={useMandateConsole(svc)} scope={scope} directory={directory} directoryState={directoryState} paid={paid} />
}

/** 卡片本體：只依 `m` 繪製，不直接碰錢包與網路 */
function MandateCardView({
  m,
  scope,
  directory,
  directoryState,
  paid,
}: {
  m: MandateConsole
  scope: DeploymentScope | null
  directory: readonly ProviderSummary[]
  directoryState: DirectoryState
  paid: PaidProviders
}) {
  const [policyFor, setPolicyFor] = useState<string | null>(null)
  // 從供應商頁帶來、要預先加入的供應商。phase：waiting = 等 Gateway 的委託資料；choose = 等使用者選委託；
  // none = 沒有可設定政策的委託；target = 已決定加到哪一份（政策表單已打開）
  const [incoming, setIncoming] = useState<{ provider: string; phase: 'waiting' | 'choose' | 'none' | 'target'; target: string | null } | null>(null)
  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname() ?? '/agent'
  const requested = params?.get('addProvider') ?? null
  const ready = m.service.status === 'ready'
  const canSign = m.block === null
  // 網址更新是非同步的：同一個參數只處理一次
  const consumed = useRef<string | null>(null)
  useEffect(() => {
    if (!requested || !ready || consumed.current === requested) return
    consumed.current = requested
    const next = new URLSearchParams(params?.toString() ?? '')
    next.delete('addProvider')
    const rest = next.toString()
    router.replace(rest === '' ? pathname : `${pathname}?${rest}`, { scroll: false })
    if (isAddressLike(requested)) setIncoming({ provider: requested, phase: 'waiting', target: null })
  }, [requested, ready, params, pathname, router])
  // 可不可以設定政策要看 Gateway 的委託資料（政策、下一步）：讀到之後才決定
  const gatewayReady = m.gateway.state === 'ready'
  useEffect(() => {
    if (incoming?.phase !== 'waiting' || !gatewayReady) return
    const targets = m.rows.filter(canSetPolicy)
    if (targets.length === 1) {
      setIncoming({ provider: incoming.provider, phase: 'target', target: targets[0].mandateHash })
      setPolicyFor(targets[0].mandateHash)
    } else {
      setIncoming({ provider: incoming.provider, phase: targets.length === 0 ? 'none' : 'choose', target: null })
    }
  }, [incoming, gatewayReady, m.rows])
  // 打開的政策表單可能在畫面外（委託卡片排在登入、連接器與白名單之後）：捲過去。
  // 不能簽名時表單不會出現，改由上方的提示說明原因，不捲動
  const target = incoming?.target ?? null
  useEffect(() => {
    if (!target || !canSign) return
    const frame = requestAnimationFrame(() => document.getElementById(mandateDomId(target))?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    return () => cancelAnimationFrame(frame)
  }, [target, canSign])
  const closePolicy = () => {
    setPolicyFor(null)
    setIncoming(null)
  }
  const [revokeTarget, setRevokeTarget] = useState<MandateRow | null>(null)

  const busy = m.flow.busy
  // idle = 沒有查詢條件（例如 Gateway 停機、環境未就緒）：不是載入中，額度顯示為讀不到
  const gatewayLoading = m.gateway.state === 'loading'
  const explorer = appConfig.deployment ? explorerUrl(appConfig.deployment.chainId) : null

  return (
    <section className="card" aria-labelledby="agent-mandates">
      <div className="card-header">
        <h2 id="agent-mandates" className="card-title">
          {t("支出委託")}
        </h2>
        <button type="button" className="btn-ghost btn-sm" onClick={m.refresh} disabled={busy}>
          {t("重新整理")}
        </button>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">{t("在額度內，Claude 自己付款，不用逐筆簽名。")}</p>

        {m.blockMessage && (
          <Notice tone="warning">
            <p>{m.blockMessage}</p>
          </Notice>
        )}
        {canSign && m.eth.low && (
          <Notice tone="warning">
            <p>{t("錢包的 ETH 很少。撤銷、Exit 與爭議要自己出 gas。")}</p>
          </Notice>
        )}

        {incoming && (incoming.phase !== 'target' || !canSign) && (
          <Notice
            tone={incoming.phase === 'none' || incoming.phase === 'target' || (incoming.phase === 'waiting' && !gatewayLoading) ? 'warning' : 'info'}
            title={t("加入 {0}", shortAddress(incoming.provider))}
            action={
              <button type="button" className="btn-ghost btn-sm" onClick={closePolicy}>
                {t("取消")}
              </button>
            }
          >
            {incoming.phase === 'target' ? (
              <p>{t("要先能用錢包簽名，才能修改政策並加入這個供應商。{0}", m.blockMessage ?? '')}</p>
            ) : incoming.phase === 'waiting' ? (
              <p>{gatewayLoading ? t("正在讀取委託…") : t("Gateway 的委託資料暫時讀不到，讀到後會自動繼續。")}</p>
            ) : incoming.phase === 'none' ? (
              <p>{t("還沒有可以設定政策的委託。先建立並登記委託，再到政策加入這個供應商。")}</p>
            ) : (
              <>
                <p>{t("要加入哪一份委託的允許清單？")}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {m.rows.filter(canSetPolicy).map((row) => (
                    <button
                      key={row.mandateHash}
                      type="button"
                      className="btn-secondary btn-sm font-mono"
                      onClick={() => {
                        setIncoming({ provider: incoming.provider, phase: 'target', target: row.mandateHash })
                        setPolicyFor(row.mandateHash)
                      }}
                    >
                      {shortAddress(row.mandateHash)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </Notice>
        )}

        <MandateForm disabled={!canSign} busy={busy} onSubmit={(input) => void m.create(input)} />

        {m.flow.status !== 'idle' && m.current && (
          <div className="space-y-3 rounded-[12px] bg-surface-subtle p-4">
            <p className="text-sm font-medium text-ink">{actionLabel(m.current.action)}</p>
            <FlowSteps steps={m.flow.steps} status={m.flow.status} error={m.flow.error} explorer={explorer} />
            {m.flow.status === 'done' && m.notice && <p className="text-sm text-ink">{m.notice}</p>}
            {!busy && (
              <button type="button" className="btn-ghost btn-sm" onClick={m.flow.reset}>
                {t("關閉")}
              </button>
            )}
          </div>
        )}

        {m.service.status === 'error' && (
          <Notice tone="error" title={t("無法載入委託")} action={<button type="button" className="btn-secondary btn-sm" onClick={m.service.reload}>{t("重試")}</button>}>
            <p>{m.service.error}</p>
          </Notice>
        )}
        {m.gateway.state === 'error' && (
          <Notice tone="warning" title={t("Gateway 的額度讀不到")} action={<button type="button" className="btn-secondary btn-sm" onClick={m.refresh}>{t("重試")}</button>}>
            <p>{describeApiError(m.gateway.error)}</p>
          </Notice>
        )}
        {(m.service.status === 'idle' || m.service.status === 'loading') && m.rows.length === 0 && (
          <div className="skeleton h-20 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}
        {m.service.status === 'ready' && m.rows.length === 0 && <EmptyState icon={<ShieldCheck size={18} />} title={t("還沒有委託")} />}
        {m.rows.length > 0 && (
          <ul className="divide-y divide-line">
            {m.rows.map((row) => (
              <MandateItem
                key={row.mandateHash}
                row={row}
                policy={m.policies.get(row.mandateHash)}
                allowlist={m.allowlist}
                scope={scope}
                directory={directory}
                directoryState={directoryState}
                paid={paid}
                domId={mandateDomId(row.mandateHash)}
                addProviders={incoming && incoming.target === row.mandateHash ? [incoming.provider] : undefined}
                gatewayLoading={gatewayLoading}
                busy={busy}
                canSign={canSign}
                openPolicy={policyFor === row.mandateHash}
                onOpenPolicy={(open) => (open ? setPolicyFor(row.mandateHash) : closePolicy())}
                onSavePolicy={(input) => {
                  closePolicy()
                  void m.savePolicy(row.mandateHash, input)
                }}
                onStop={() => void m.stop(row.mandateHash)}
                onRevoke={() => setRevokeTarget(row)}
                onRetire={() => void m.retire(row)}
              />
            ))}
          </ul>
        )}

        <p className="text-xs text-text-muted">{t("服務停機時，可以用自己的錢包撤銷：按「撤銷」，選「自己送出」（要有 ETH）。")}</p>
      </div>

      <ConfirmDialog
        open={revokeTarget !== null}
        title={t("撤銷這份委託？")}
        confirmLabel={t("撤銷（Gateway 代送）")}
        busy={busy}
        onConfirm={() => {
          const row = revokeTarget
          setRevokeTarget(null)
          if (row) void m.revoke(row, 'relay')
        }}
        onCancel={() => setRevokeTarget(null)}
      >
        {revokeTarget && (
          <>
            <p className="font-mono text-xs">{shortAddress(revokeTarget.mandateHash)}</p>
            <p>{t("撤銷前已簽發、仍在期限內的憑證，之後仍可能結算。")}</p>
            {!canSign && <p className="text-amber-800">{m.blockMessage}</p>}
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={!canSign || busy}
                onClick={() => {
                  const row = revokeTarget
                  setRevokeTarget(null)
                  void m.revoke(row, 'self')
                }}
              >
                {t("自己送出（要有 ETH）")}
              </button>
            </div>
          </>
        )}
      </ConfirmDialog>
    </section>
  )
}
