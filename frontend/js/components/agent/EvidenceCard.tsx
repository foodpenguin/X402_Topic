'use client'
import { t } from '@/libs/i18n'

/**
 * 憑證與證據（規劃 6.5「擁有者取得證據的方式」、AC-8 的前端部分）：
 * 登入後列出代理服務上這個帳戶的憑證，把每張的證據 JSON 同步到這個瀏覽器的 IndexedDB（以憑證編號為鍵，只增不刪），
 * 並提供單張與全部匯出成檔案。證據是爭議時的主要憑據（SessionKey 授權、Voucher、供應商簽的 Receipt）：
 * 代理服務不在線上或不配合時，本機的這一份與匯出的檔案就是退路。
 * 合併是逐筆聯集：本機已有的 Voucher、Receipt 不會因為代理服務少給或改了而消失；差異會標示出來。
 * 每次同步會重算證據包的雜湊（RFC 8785 JCS + keccak256），與回應的 bundleHash 不符時標示為未驗證。
 */
import { Download, RefreshCw } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { saveTextFile } from '@/js/components/agents/download'
import { EmptyState, StatusBadge } from '@/js/components/ui/primitives'
import { type EvidenceRow } from '@/libs/agent-evidence-store'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useAgentEvidence } from '@/libs/hooks/useAgentEvidence'
import type { Tone } from '@/libs/credentials'
import { formatDateTime, formatUsdc, shortAddress } from '@/libs/format'

const STATE_LABEL: Record<string, { tone: Tone; label: () => string }> = {
  active: { tone: 'success', label: () => t("使用中") },
  expired: { tone: 'neutral', label: () => t("已到期") },
  key_destroyed: { tone: 'neutral', label: () => t("金鑰已銷毀") },
  deactivated: { tone: 'neutral', label: () => t("已停用") },
  unknown: { tone: 'warning', label: () => t("結果未知") },
  broken: { tone: 'warning', label: () => t("異常") },
}

const when = (ms: number | null): string => (ms === null ? '—' : formatDateTime(new Date(ms)) ?? '—')

function RowItem({ row, failure, onExport }: { row: EvidenceRow; failure: string | undefined; onExport: () => void }) {
  const state = row.state ? STATE_LABEL[row.state] : undefined
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono text-xs text-ink" title={row.macaroonId}>
            {row.macaroonId.length > 24 ? `${row.macaroonId.slice(0, 13)}…${row.macaroonId.slice(-6)}` : row.macaroonId}
          </span>
          {row.state && <StatusBadge tone={state?.tone ?? 'neutral'}>{state ? state.label() : row.state}</StatusBadge>}
          {row.stored ? <StatusBadge tone="success">{t("已存到本機")}</StatusBadge> : <StatusBadge tone="neutral">{t("尚未存到本機")}</StatusBadge>}
        </div>
        <p className="text-xs text-text-secondary">
          {t("供應商 {0} · 呼叫 {1} 次 · 已花費 {2} USDC", shortAddress(row.provider) ?? '—', row.calls ?? '—', row.spent === null ? '—' : formatUsdc(row.spent) ?? row.spent)}
        </p>
        <p className="text-xs text-text-muted">
          {row.stored ? t("本機證據 {0} 筆 · 存入時間 {1} · 到期 {2}", row.entries ?? 0, when(row.syncedAtMs), when(row.expiresAtMs)) : t("到期 {0}", when(row.expiresAtMs))}
        </p>
        {failure && <p className="text-xs text-red-700">{t("這一張沒有同步成功：{0}", failure)}</p>}
        {row.conflicts > 0 && (
          <p className="text-xs text-amber-800">
            {t("代理服務回傳的證據與本機保存的有 {0} 處不一致（少了條目或內容不同）。本機的條目都保留著，請匯出這一張備份。", row.conflicts)}
          </p>
        )}
        {row.integrity === 'unverified' && <p className="text-xs text-amber-800">{t("這一張的證據包雜湊與代理服務回報的不符（或沒有雜湊），尚未驗證。")}</p>}
      </div>
      <button type="button" className="btn-secondary btn-sm" onClick={onExport} disabled={!row.stored}>
        <Download size={14} aria-hidden />
        {t("匯出")}
      </button>
    </li>
  )
}

export default function EvidenceCard({ svc }: { svc: AgentServiceState }) {
  const wallet = useActiveWallet()
  const ev = useAgentEvidence(svc, wallet.status === 'connected' ? wallet.address : null)

  const save = (file: { filename: string; text: string } | null) => {
    if (file) saveTextFile(file.filename, file.text)
  }
  const storedCount = ev.rows.filter((r) => r.stored).length

  return (
    <section className="card" aria-labelledby="agent-evidence">
      <div className="card-header">
        <h2 id="agent-evidence" className="card-title">
          {t("憑證與證據")}
        </h2>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary btn-sm" onClick={ev.sync} disabled={!ev.signedIn || !ev.ready || ev.syncing} aria-busy={ev.syncing ? 'true' : undefined}>
            <RefreshCw size={14} aria-hidden />
            {ev.syncing ? t("同步中…") : t("立即同步")}
          </button>
          <button type="button" className="btn-secondary btn-sm" onClick={() => save(ev.exportAll())} disabled={storedCount === 0}>
            <Download size={14} aria-hidden />
            {t("匯出全部")}
          </button>
        </div>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">
          {t("每張憑證的證據（SessionKey 授權、Voucher、供應商簽的 Receipt）會同步一份到這個瀏覽器，只增不刪。發生爭議、而代理服務不在線上或不配合時，用這一份或匯出的檔案就能出示。")}
        </p>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span className="text-text-secondary">
            {t("最後同步時間：{0}", ev.lastSyncMs === null ? t("尚未同步") : when(ev.lastSyncMs))}
          </span>
          {ev.lastAttemptMs !== null && ev.lastAttemptMs !== ev.lastSyncMs && (
            <span className="text-xs text-text-muted">{t("最近一次嘗試：{0}（有失敗的項目）", when(ev.lastAttemptMs))}</span>
          )}
        </div>

        {ev.ready && !ev.persistent && (
          <Notice tone="warning" title={t("這個瀏覽器不能永久保存證據")}>
            <p>{t("瀏覽器的本機儲存（IndexedDB）不可用，可能是私密瀏覽模式或被設定封鎖。同步的證據只暫存在這個分頁的記憶體，關閉或重新整理後就會消失；請同步後立刻按「匯出」存成檔案。其他功能不受影響。")}</p>
          </Notice>
        )}

        {!ev.signedIn && (
          <Notice tone="info">
            <p>{ev.rows.length > 0 ? t("登入代理服務後才能同步新的證據。下面是之前已經存到這個瀏覽器的證據，不登入也可以匯出。") : t("登入代理服務後，會自動列出你的憑證並同步證據。")}</p>
          </Notice>
        )}

        {ev.error && (
          <Notice tone="error" title={t("沒有完成")}>
            <p>{ev.error}</p>
          </Notice>
        )}

        {ev.syncing && ev.progress && (
          <p className="text-xs text-text-muted" role="status">
            {t("同步中：{0} / {1}", ev.progress.done, ev.progress.total)}
          </p>
        )}

        {ev.result && !ev.syncing && !ev.result.cancelled && (
          <Notice tone={ev.result.failed.length > 0 || ev.result.regressed.length > 0 || ev.result.conflicted.length > 0 || ev.result.unverified.length > 0 ? 'warning' : 'info'} title={ev.result.failed.length > 0 ? t("同步完成，但有 {0} 張失敗", ev.result.failed.length) : t("同步完成")}>
            <p>{t("共 {0} 張：新增 {1}、更新 {2}、沒有變動 {3}。", ev.result.total, ev.result.created, ev.result.updated, ev.result.unchanged)}</p>
            {ev.result.regressed.length > 0 && (
              <p>{t("有 {0} 張的證據，代理服務回傳的內容少了本機已保存的條目。本機的條目都保留著，沒有被覆蓋；請留意代理服務是否遺失了資料，並匯出備份。", ev.result.regressed.length)}</p>
            )}
            {ev.result.conflicted.length > 0 && (
              <p>{t("有 {0} 張的證據，代理服務回傳的條目與本機保存的同一筆內容不同。本機保留原本的那一筆；爭議時請以匯出的檔案為準，並留意代理服務是否改動了證據。", ev.result.conflicted.length)}</p>
            )}
            {ev.result.unverified.length > 0 && (
              <p>{t("有 {0} 張的證據包雜湊與代理服務回報的不符（或沒有雜湊）。內容仍已合併保存，但尚未驗證。", ev.result.unverified.length)}</p>
            )}
            {ev.result.failed.length > 0 && <p>{t("失敗的項目不會影響已存到本機的證據；請稍後按「立即同步」重試。")}</p>}
          </Notice>
        )}

        {!ev.ready && (
          <div className="skeleton h-20 w-full" aria-busy="true">
            <span className="sr-only">{t("載入中")}</span>
          </div>
        )}

        {ev.ready && ev.rows.length === 0 && !ev.syncing && (
          <EmptyState title={ev.signedIn ? t("還沒有憑證") : t("本機還沒有證據")}>
            {ev.signedIn ? t("Claude 提出的付款請求經你簽名核准後，會在這裡出現。") : t("登入代理服務後會自動同步。")}
          </EmptyState>
        )}

        {ev.rows.length > 0 && (
          <ul className="divide-y divide-line">
            {ev.rows.map((row) => (
              <RowItem key={row.macaroonId} row={row} failure={ev.failures[row.macaroonId]} onExport={() => save(ev.exportOne(row.macaroonId))} />
            ))}
          </ul>
        )}

        <p className="text-xs text-text-muted">{t("證據不含任何私鑰，但包含供應商、金額與簽名；匯出的檔案請妥善保管。")}</p>
      </div>
    </section>
  )
}
