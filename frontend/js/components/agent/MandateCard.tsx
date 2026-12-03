'use client'
import { t } from '@/libs/i18n'

/**
 * 支出委託卡片（AGENT_MANDATE_PLAN_2026-12 第 7 節）：建立 → 登記 → 政策、額度與狀態、緊急停用、撤銷。
 * 只有外部錢包可以簽（Email 錢包只顯示一行原因）；要簽的內容一律由主控台自己組出並核對，不採用代理服務提供的 typed data。
 * 「請求已送出」「交易已確認」「Gateway 已同步」是三個獨立的步驟，見流程進度。
 */
import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import MandateForm from '@/js/components/agent/MandateForm'
import MandateItem from '@/js/components/agent/MandateItem'
import Notice from '@/js/components/status/Notice'
import FlowSteps from '@/js/components/tx/FlowSteps'
import ConfirmDialog from '@/js/components/ui/ConfirmDialog'
import { saveTextFile } from '@/js/components/ui/download'
import { EmptyState } from '@/js/components/ui/primitives'
import { describeApiError } from '@/libs/api/errors'
import { explorerUrl } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import { shortAddress } from '@/libs/format'
import { useMandateConsole, type MandateAction, type MandateConsole } from '@/libs/hooks/useMandates'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'
import { revokeScriptCommand } from '@/libs/mandate-flow'
import type { MandateRow } from '@/libs/mandate-view'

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
    case 'export':
      return t("匯出撤銷")
  }
}

/** 接上資料與動作的卡片（登入代理服務之後才會繪製） */
export default function MandateCard({ svc }: { svc: AgentServiceState }) {
  return <MandateCardView m={useMandateConsole(svc)} />
}

/** 卡片本體：只依 `m` 繪製，不直接碰錢包與網路（版面檢查可以餵假的 m） */
export function MandateCardView({ m }: { m: MandateConsole }) {
  const [policyFor, setPolicyFor] = useState<string | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<MandateRow | null>(null)
  const [exported, setExported] = useState<{ file: string; command: string } | null>(null)

  const busy = m.flow.busy
  const canSign = m.block === null
  // idle = 沒有查詢條件（例如 Gateway 停機、環境未就緒）：不是載入中，額度顯示為讀不到
  const gatewayLoading = m.gateway.state === 'loading'
  const explorer = appConfig.deployment ? explorerUrl(appConfig.deployment.chainId) : null

  const exportRevoke = async (row: MandateRow) => {
    setRevokeTarget(null)
    setExported(null)
    const out = await m.exportRevoke(row)
    if (!out) return
    const file = `settle402-revoke-${out.mandateHash.slice(2, 10)}.json`
    saveTextFile(file, JSON.stringify(out, null, 2))
    setExported({ file, command: revokeScriptCommand(file, out) })
  }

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

        {exported && (
          <Notice tone="info" title={t("已存成 {0}", exported.file)}>
            <p>{t("交給任何人送出，不需要你的 ETH。這份簽名只能撤銷這一份委託。")}</p>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-[8px] bg-surface p-2 font-mono text-xs">{exported.command}</pre>
          </Notice>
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
                gatewayLoading={gatewayLoading}
                busy={busy}
                canSign={canSign}
                openPolicy={policyFor === row.mandateHash}
                onOpenPolicy={(open) => setPolicyFor(open ? row.mandateHash : null)}
                onSavePolicy={(input) => {
                  setPolicyFor(null)
                  void m.savePolicy(row.mandateHash, input)
                }}
                onStop={() => void m.stop(row.mandateHash)}
                onRevoke={() => setRevokeTarget(row)}
                onRetire={() => void m.retire(row)}
              />
            ))}
          </ul>
        )}

        <details className="text-sm text-text-secondary">
          <summary className="cursor-pointer select-none">{t("服務停機時")}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>{t("用自己的錢包撤銷：按「撤銷」，選「自己送出」（要有 ETH）。")}</li>
            <li>{t("或匯出簽好的撤銷，交給任何人用 Backend/scripts/revoke-mandate.js 送出，不需要你的 ETH。")}</li>
          </ul>
        </details>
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
              <button type="button" className="btn-secondary btn-sm" disabled={!canSign || busy} onClick={() => void exportRevoke(revokeTarget)}>
                {t("匯出簽好的撤銷")}
              </button>
            </div>
          </>
        )}
      </ConfirmDialog>
    </section>
  )
}
