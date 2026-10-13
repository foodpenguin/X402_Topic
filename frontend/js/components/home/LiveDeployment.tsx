'use client'

/**
 * 首頁右側的「目前部署」面板：網路、Vault、同步狀態與協議參數，即時取自 GET /meta。
 * Gateway 連不上時改顯示協議規格（Protocol_Spec_v3 §2）中的參數，並標明來源。
 */
import { ExternalLink } from 'lucide-react'
import { homeText as text } from '@/lang/home'
import { chainDisplayName, explorerUrl } from '@/libs/chains'
import { formatBlock, shortAddress } from '@/libs/format'
import { useEnvironment } from '@/libs/hooks/useEnvironment'

/** 規格 §2 的預設值（Gateway 不可用時使用） */
const SPEC_PARAMS: Record<string, number> = {
  maxMacaroonTtl: 3600,
  reportGrace: 900,
  settlementGrace: 7200,
  selfSettleWindow: 7200,
  disputeWindow: 259200,
  settlementIntervalSec: 3600,
}

function duration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '—'
  if (seconds % 86_400 === 0) return `${seconds / 86_400} 天`
  if (seconds % 3_600 === 0) return `${seconds / 3_600} 小時`
  if (seconds % 60 === 0) return `${seconds / 60} 分鐘`
  return `${seconds} 秒`
}

const statusText: Record<string, { label: string; tone: string }> = {
  synced: { label: '已同步', tone: 'text-emerald-600' },
  lagging: { label: '同步中', tone: 'text-amber-500' },
  degraded: { label: '資料不完整', tone: 'text-red-500' },
  unknown: { label: '狀態未知', tone: 'text-gray-400' },
}

export default function LiveDeployment() {
  const { environment } = useEnvironment()
  const live = environment.status === 'ready' ? environment.meta : null
  const params = live ? live.params : SPEC_PARAMS
  const explorer = live ? explorerUrl(live.chainId) : null
  const vault = live?.deployment.contracts.vault ?? null
  const status = live ? statusText[live.indexer.status] ?? statusText.unknown : null

  const rows: { label: string; value: React.ReactNode }[] = [
    { label: '憑證最長有效', value: duration(params.maxMacaroonTtl) },
    { label: '結算週期', value: `每 ${duration(params.settlementIntervalSec)}` },
    { label: '結算寬限（需 Gateway 附署）', value: duration(params.settlementGrace) },
    { label: '供應商自行結算時段', value: duration(params.selfSettleWindow) },
    { label: '爭議窗口（自上鏈起）', value: duration(params.disputeWindow) },
  ]
  if (live && params.challengePeriod !== undefined) rows.push({ label: 'Exit 挑戰期', value: duration(params.challengePeriod) })
  if (live && params.settlementFeeBps !== undefined) {
    rows.push({ label: '結算手續費', value: params.settlementFeeBps === 0 ? '0%' : `${params.settlementFeeBps / 100}%` })
  }

  return (
    <div className="card overflow-hidden shadow-pop">
      <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
        <p className="text-sm font-semibold text-ink">{text.live.title}</p>
        <span className="inline-flex items-center gap-1.5 text-xs text-text-muted">
          <span className={`dot ${live ? 'text-emerald-600' : 'text-gray-400'}`} aria-hidden />
          {live ? text.live.caption : '協議規格'}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-px bg-line">
        <div className="bg-surface px-5 py-4">
          <p className="label">網路</p>
          <p className="mt-1 text-sm font-medium text-ink">{live ? chainDisplayName(live.chainId) : 'Base Sepolia'}</p>
          <p className="text-xs text-text-muted">chainId {live ? live.chainId : 84532}</p>
        </div>
        <div className="bg-surface px-5 py-4">
          <p className="label">資料同步</p>
          {live && status ? (
            <>
              <p className="mt-1 inline-flex items-center gap-1.5 text-sm font-medium text-ink">
                <span className={`dot ${status.tone}`} aria-hidden />
                {status.label}
              </p>
              <p className="text-xs text-text-muted">區塊 {formatBlock(live.indexer.appliedBlock) ?? '—'}</p>
            </>
          ) : (
            <p className="mt-1 text-sm text-text-muted">—</p>
          )}
        </div>
      </div>

      {vault && (
        <div className="flex items-center justify-between border-t border-line px-5 py-3 text-sm">
          <span className="label">Vault 合約</span>
          {explorer ? (
            <a
              href={`${explorer}/address/${vault}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-mono text-[0.8125rem] text-text-secondary hover:text-ink"
            >
              {shortAddress(vault)}
              <ExternalLink size={12} aria-hidden />
            </a>
          ) : (
            <span className="address">{shortAddress(vault)}</span>
          )}
        </div>
      )}

      <dl className="border-t border-line px-5 py-2">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-4 py-2 text-sm">
            <dt className="text-text-secondary">{row.label}</dt>
            <dd className="font-medium tabular-nums text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>
      {!live && <p className="border-t border-line bg-surface-subtle px-5 py-2.5 text-xs text-text-muted">{text.live.fallback}</p>}
    </div>
  )
}
