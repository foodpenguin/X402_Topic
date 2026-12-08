'use client'
import { t } from '@/libs/i18n'

/**
 * 資料同步狀態。資料來自 `GET /meta` 的 indexer 欄位。
 *
 * 只有 Gateway 回報 synced 才顯示「已同步」；其餘狀態都會提示數值可能過期或不完整。
 * 預設只顯示「狀態 · 時間」一行（時間不是今天時會帶日期）；展開「詳細資訊」才看到網路與 Vault、合約位址是否內建核對、
 * Gateway 回報的治理是否有 timelock（`meta.timelock`，連到風險說明）、落後區塊數（只在落後時），
 * 以及區塊進度。區塊進度各有不同來源，分開標示、不可混用：
 *   已套用  Indexer 連續、完整套用到帳本的最高區塊（indexer.appliedBlock），帳本數字反映到這裡為止
 *   已掃描  已從鏈上取回事件的最高區塊（indexer.scannedBlock），可能領先已套用
 *   safe    鏈上已達 safe finality 的高度（indexer.safeBlock；RPC 不可用時未知）
 * chainId 對一般使用者沒有可做的事，不顯示。
 */
import Link from 'next/link'
import Notice, { TextButton } from '@/js/components/status/Notice'
import { envText, syncText } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import type { Meta } from '@/libs/api/types'
import { chainDisplayName } from '@/libs/chains'
import { dateFromIso, formatBlock, formatCount, formatTime, shortAddress } from '@/libs/format'
import type { EnvironmentResult } from '@/libs/hooks/useEnvironment'

/** 一行狀態用的時間：今天只顯示「時:分」，其餘加上「月/日」（例如 12/06 19:24）。 */
function clockLabel(date: Date | null): string | null {
  const time = formatTime(date)?.slice(0, 5)
  if (!date || !time) return null
  const now = new Date()
  if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return time
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}/${day} ${time}`
}

function statusLabel(meta: Meta): { text: string; dot: string; detail: string | null } {
  const indexer = meta.indexer
  switch (indexer.status) {
    case 'synced':
      return { text: syncText.synced, dot: 'bg-emerald-500', detail: null }
    case 'lagging': {
      return {
        text: syncText.laggingShort,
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
  const reportedDate = dateFromIso(indexer.updatedAt)

  // 預設只顯示一行：狀態與時間（時分，不含秒）
  const shown = metaStale ? syncText.lastKnown(label.text) : label.text
  const clock = clockLabel(reportedDate ?? (metaUpdatedAt > 0 ? new Date(metaUpdatedAt) : null))
  const summary = clock ? syncText.summaryTime(shown, clock) : shown
  const lagBlocks = indexer.status === 'lagging' ? formatCount(indexer.lagBlocks) : null
  // 區塊進度：已套用、已掃描、safe 各自標示；沒有數值的項目不列（已套用除外，未知也要說明）
  const applied = formatBlock(indexer.appliedBlock)
  const scanned = formatBlock(indexer.scannedBlock)
  const safe = formatBlock(indexer.safeBlock)
  const progress = [
    applied ? t("已套用到帳本：區塊 {0}", applied) : t("已套用到帳本：Gateway 尚未回報"),
    scanned ? t("已掃描：區塊 {0}", scanned) : null,
    safe ? t("鏈上已確認：區塊 {0}", safe) : null,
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
      <div className="text-xs text-text-muted">
        <p className="inline-flex items-center gap-1.5 font-medium text-text-secondary">
          <span className={`w-1.5 h-1.5 rounded-full ${metaStale ? 'bg-gray-400' : label.dot}`} aria-hidden />
          {summary}
        </p>
        {label.detail && <p className="mt-1">{label.detail}</p>}
        <details className="mt-1">
          <summary className="cursor-pointer select-none underline underline-offset-2">{syncText.detailsLabel}</summary>
          <div className="mt-2 space-y-1.5">
            <p>{syncText.source(chainDisplayName(meta.chainId), shortAddress(meta.deployment.contracts.vault) ?? '—')}</p>
            <p>{environment.pinned ? syncText.pinned : envText.unpinnedDisclosure}</p>
            {(meta.timelock === false || meta.timelock === true) && (
              <p>
                {syncText.governanceLabel}{t("：")}
                {meta.timelock === false ? syncText.noTimelock : syncText.timelock}{' '}
                <Link href="/docs/risks" className="underline underline-offset-2 hover:text-ink">
                  {syncText.governanceLink}
                </Link>
              </p>
            )}
            <p>{progress.join(' · ')}</p>
            {indexer.status === 'lagging' && <p>{lagBlocks ? syncText.lagging(lagBlocks) : syncText.laggingUnknown}</p>}
          </div>
        </details>
      </div>
    </div>
  )
}
