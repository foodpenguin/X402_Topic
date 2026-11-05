'use client'
import { t } from '@/libs/i18n'

/**
 * 資料同步狀態（TASK-FE-A7）。資料來自 `GET /meta` 的 indexer 欄位。
 *
 * 顯示的進度各有不同來源，不可混為一談：
 *   safe 區塊      鏈上已達 safe finality 的高度（RPC 不可用時未知）
 *   已套用區塊    Indexer 連續、完整套用到帳本的最高區塊（appliedBlock；不是已掃描的 scannedBlock）
 *   Indexer 回報時間  Gateway 端產生這份同步狀態的時間
 *   畫面取得時間  瀏覽器最近一次成功取得 meta 的時間
 * 只有 Gateway 回報 synced 才顯示「已同步」；其餘狀態都會提示數值可能過期或不完整。
 * 資料來源旁另揭露：合約位址是否已在建置時釘選，以及 Gateway 回報的治理是否有 timelock（`meta.timelock`，D17）。
 */
import Notice, { TextButton } from '@/js/components/status/Notice'
import { envText, syncText } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import type { Meta } from '@/libs/api/types'
import { chainDisplayName } from '@/libs/chains'
import { dateFromIso, formatBlock, formatCount, formatTime, shortAddress } from '@/libs/format'
import type { EnvironmentResult } from '@/libs/hooks/useEnvironment'

function statusLabel(meta: Meta): { text: string; dot: string; detail: string | null } {
  const indexer = meta.indexer
  switch (indexer.status) {
    case 'synced':
      return { text: syncText.synced, dot: 'bg-emerald-500', detail: null }
    case 'lagging': {
      const blocks = formatCount(indexer.lagBlocks)
      return {
        text: blocks ? syncText.lagging(blocks) : syncText.laggingUnknown,
        dot: 'bg-amber-500',
        detail: null,
      }
    }
    case 'degraded': {
      const parts: string[] = []
      if (indexer.gaps && indexer.gaps.count > 0) {
        parts.push(syncText.degradedGaps(indexer.gaps.count, formatBlock(indexer.gaps.lowestBlock)))
      }
      if (indexer.reason) parts.push(indexer.reason)
      return { text: syncText.degraded, dot: 'bg-red-500', detail: parts.length > 0 ? parts.join(t("；")) : null }
    }
    case 'unknown':
      return {
        text:
          indexer.rawStatus !== '' && indexer.rawStatus !== 'unknown'
            ? syncText.unknownRaw(indexer.rawStatus)
            : syncText.unknown,
        dot: 'bg-gray-400',
        detail: indexer.reason,
      }
  }
}

export default function SyncStatus({ result }: { result: EnvironmentResult }) {
  const { environment, retry, isFetching, metaUpdatedAt } = result
  if (environment.status !== 'ready') return null

  const { meta, metaStale, metaError } = environment
  const indexer = meta.indexer
  const label = statusLabel(meta)
  const fetchedAt = metaUpdatedAt > 0 ? formatTime(new Date(metaUpdatedAt)) : null
  const reportedAt = formatTime(dateFromIso(indexer.updatedAt))
  const applied = formatBlock(indexer.appliedBlock)
  const safe = formatBlock(indexer.safeBlock)

  const progress = [
    applied ? syncText.applied(applied) : syncText.appliedUnknown,
    safe ? syncText.safe(safe) : syncText.safeUnknown,
    reportedAt ? syncText.gatewayUpdated(reportedAt) : null,
    fetchedAt ? syncText.fetchedAt(fetchedAt) : null,
  ].filter((part): part is string => part !== null)

  return (
    <div className="mt-6 space-y-2">
      {metaStale && (
        <Notice
          tone="warning"
          action={
            <TextButton onClick={retry} disabled={isFetching}>
              {isFetching ? envText.retrying : envText.retry}
            </TextButton>
          }
        >
          <p>{syncText.metaStale(metaError ? describeApiError(metaError) : envText.unavailableTitle, fetchedAt ?? '—')}</p>
        </Notice>
      )}
      <div className="text-xs text-text-muted space-y-1">
        <p>
          {syncText.source(
            chainDisplayName(meta.chainId),
            meta.chainId,
            shortAddress(meta.deployment.contracts.vault) ?? '—'
          )}
          {environment.pinned ? ` · ${syncText.pinned}` : ''}
          {meta.timelock === false ? ` · ${syncText.noTimelock}` : meta.timelock === true ? ` · ${syncText.timelock}` : ''}
        </p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-flex items-center gap-1.5 font-medium text-text-secondary">
            <span className={`w-1.5 h-1.5 rounded-full ${metaStale ? 'bg-gray-400' : label.dot}`} aria-hidden />
            {metaStale ? syncText.lastKnown(label.text) : label.text}
          </span>
          <span>{progress.join(' · ')}</span>
        </p>
        {label.detail && <p>{label.detail}</p>}
      </div>
    </div>
  )
}
